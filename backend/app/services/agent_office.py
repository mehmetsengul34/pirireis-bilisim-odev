# -*- coding: utf-8 -*-
"""
Ajan Ofisi — gerçek zamanlı olay yayını.

Soru bankası ajanlarının (ai_agent_service.py) koduna DOKUNMADAN, metotlarını dışarıdan
sararak "başladı / soru yazıyor / denetliyor / bitirdi" olaylarını üretir. Olaylar bellekte
kısa bir halkada tutulur ve /api/exams/agents/office/stream üzerinden canlı yayınlanır.

- install() uygulama açılışında bir kez çağrılır (app/main.py).
- Hiçbir ajan davranışı değişmez; sarmalayıcı hata verse bile asıl metot çalışmaya devam eder.
- Tek süreçli uvicorn için tasarlanmıştır (Render/Railway yapılandırması böyle).
"""

import contextvars
import functools
import inspect
import threading
import time
from collections import deque
from datetime import datetime
from typing import Any, Dict, List, Optional

from sqlalchemy import event

# --------------------------------------------------------------------------------------
# Ajan tanımları: ofiste görünen ad, rol ve masa
# --------------------------------------------------------------------------------------
AGENTS: List[Dict[str, str]] = [
    {"key": "AutonomousCoordinator", "name": "Koordinatör", "role": "Döngüyü yönetir"},
    {"key": "NightlyPoolSynthesizer", "name": "Havuz Sentezleyici", "role": "Eksik konulara soru yazar"},
    {"key": "HighVolumeDailySynthesizerAgent", "name": "Seri Üretim", "role": "Günlük toplu soru üretir"},
    {"key": "JudgeAgent", "name": "Hakem", "role": "4 kabul kapısı denetimi"},
    {"key": "DistractorAuditAgent", "name": "Çeldirici Denetçisi", "role": "Öğrenci cevaplarını inceler"},
    {"key": "MaarifCurriculumAgent", "name": "Müfredat Uzmanı", "role": "Maarif/ÖSYM kazanımları"},
    {"key": "ContinuousLearningAgent", "name": "Stil Belleği", "role": "PDF kitapçıklardan üslup öğrenir"},
    {"key": "LegacyToNewGenTransformerAgent", "name": "Yeni Nesil Dönüştürücü", "role": "Klasik soruları dönüştürür"},
    {"key": "VisualDiagramArchitectAgent", "name": "Görsel Mimar", "role": "Sorulara SVG diyagram ekler"},
]
AGENT_KEYS = {a["key"] for a in AGENTS}

# Sarılacak metotlar: (sınıf, metot, yer, başlangıç metni)
# yer: desk (masasında), library (kütüphane), meeting (toplantı odası)
WATCHED = [
    ("AutonomousCoordinator", "run_full_autonomous_cycle", "meeting", "Tam otonom döngüyü başlatıyorum"),
    ("AutonomousCoordinator", "run_daily_200_synthesis", "meeting", "Günlük yüksek hacimli üretimi başlatıyorum"),
    ("AutonomousCoordinator", "run_legacy_transformation", "meeting", "Yeni nesil dönüşümü başlatıyorum"),
    ("MaarifCurriculumAgent", "sync_curriculum_intelligence", "library", "Maarif ve ÖSYM kazanımlarını tarıyorum"),
    ("ContinuousLearningAgent", "learn_from_training_docs", "library", "Deneme kitapçıklarından üslup çıkarıyorum"),
    ("NightlyPoolSynthesizer", "run_enrichment_cycle", "desk", "Bankadaki eksik branşları tarıyorum"),
    ("HighVolumeDailySynthesizerAgent", "run_daily_batch", "desk", "Toplu soru üretimine başlıyorum"),
    ("DistractorAuditAgent", "audit_student_submissions", "desk", "Öğrenci cevaplarında çeldiricileri inceliyorum"),
    ("LegacyToNewGenTransformerAgent", "audit_and_transform_legacy_questions", "desk", "Klasik soruları yeni nesle çeviriyorum"),
    ("VisualDiagramArchitectAgent", "audit_and_attach_visuals", "desk", "Sayısal sorulara diyagram çiziyorum"),
    ("JudgeAgent", "evaluate_quality_gates", "desk", "Soruyu kabul kapılarından geçiriyorum"),
]

# --------------------------------------------------------------------------------------
# Olay halkası ve ajan durumları
# --------------------------------------------------------------------------------------
_lock = threading.Lock()
_events: deque = deque(maxlen=400)
_next_id = 1
_state: Dict[str, Dict[str, Any]] = {
    a["key"]: {"busy": 0, "place": "desk", "text": "Masasında", "updated_at": None, "today_count": 0}
    for a in AGENTS
}
_current_agent: contextvars.ContextVar[Optional[str]] = contextvars.ContextVar("office_agent", default=None)
_judge_last_emit = 0.0
_installed = False


def _now_iso() -> str:
    return datetime.utcnow().isoformat() + "Z"


def emit(agent: str, phase: str, text: str, place: Optional[str] = None, **data: Any) -> None:
    """Bir ofis olayı kaydeder. phase: start | step | done | error | bank"""
    global _next_id
    try:
        text = str(text)[:220]
        with _lock:
            ev = {
                "id": _next_id,
                "ts": _now_iso(),
                "agent": agent,
                "phase": phase,
                "text": text,
                "place": place,
                "data": {k: v for k, v in data.items() if isinstance(v, (str, int, float, bool)) or v is None},
            }
            _next_id += 1
            _events.append(ev)
            st = _state.get(agent)
            if st is not None:
                if phase == "start":
                    st["busy"] += 1
                    st["place"] = place or st["place"]
                elif phase in ("done", "error"):
                    st["busy"] = max(0, st["busy"] - 1)
                    if st["busy"] == 0:
                        st["place"] = "desk"
                if phase in ("start", "step", "done", "error"):
                    st["text"] = text
                st["updated_at"] = ev["ts"]
    except Exception:
        # Ofis yayını asla asıl işi bozmamalı.
        pass


def events_after(last_id: int, limit: int = 200) -> List[Dict[str, Any]]:
    with _lock:
        return [e for e in _events if e["id"] > last_id][-limit:]


def recent_events(limit: int = 60) -> List[Dict[str, Any]]:
    with _lock:
        return list(_events)[-limit:]


def agent_states() -> Dict[str, Dict[str, Any]]:
    with _lock:
        return {k: dict(v) for k, v in _state.items()}


def last_event_id() -> int:
    with _lock:
        return _next_id - 1


# --------------------------------------------------------------------------------------
# Sarmalayıcılar
# --------------------------------------------------------------------------------------
def _short_result(result: Any) -> str:
    if not isinstance(result, dict):
        return "Tamamlandı"
    parts = []
    labels = {
        "questions_added": "yeni soru",
        "total_created": "yeni soru",
        "transformed_count": "dönüştürülen soru",
        "visuals_attached": "diyagram",
        "anomalies_found": "çeldirici uyarısı",
        "docs_analyzed": "kitapçık",
        "verified_in_cycle": "kapı onayı",
    }
    for key, label in labels.items():
        val = result.get(key)
        if isinstance(val, int) and val > 0:
            parts.append(f"{val} {label}")
    return "Tamamlandı: " + ", ".join(parts) if parts else "Tamamlandı"


def _judge_step(args, kwargs) -> Optional[str]:
    question = args[0] if args else kwargs.get("question")
    subject = kwargs.get("subject") or (args[1] if len(args) > 1 else None) or "Genel"
    exam_type = kwargs.get("exam_type") or (args[2] if len(args) > 2 else None) or ""
    topic = question.get("topic") if isinstance(question, dict) else None
    label = f"{exam_type} {subject}".strip()
    return f"Denetliyorum: {label}" + (f" · {topic}" if topic else "")


def _wrap(cls, method_name: str, agent: str, place: str, start_text: str) -> None:
    raw = cls.__dict__.get(method_name)
    if raw is None:
        return
    is_cm = isinstance(raw, classmethod)
    is_sm = isinstance(raw, staticmethod)
    fn = raw.__func__ if (is_cm or is_sm) else raw
    if getattr(fn, "_office_wrapped", False):
        return
    is_judge = agent == "JudgeAgent"

    def before(args, kwargs):
        global _judge_last_emit
        if is_judge:
            # Hakem saniyede çok kez çağrılabilir; ofisi boğmamak için seyrelt.
            now = time.monotonic()
            if now - _judge_last_emit < 0.8:
                return False
            _judge_last_emit = now
            emit(agent, "step", _judge_step(args[1:] if is_cm else args, kwargs) or start_text, place)
            with _lock:
                _state[agent]["today_count"] += 1
            return False
        emit(agent, "start", start_text, place)
        return True

    if inspect.iscoroutinefunction(fn):
        @functools.wraps(fn)
        async def wrapper(*args, **kwargs):
            started = before(args, kwargs)
            token = _current_agent.set(agent) if not is_judge else None
            try:
                result = await fn(*args, **kwargs)
                if started:
                    emit(agent, "done", _short_result(result), place)
                return result
            except Exception as exc:
                if started:
                    emit(agent, "error", f"Hata: {type(exc).__name__}", place)
                raise
            finally:
                if token is not None:
                    _current_agent.reset(token)
    else:
        @functools.wraps(fn)
        def wrapper(*args, **kwargs):
            started = before(args, kwargs)
            token = _current_agent.set(agent) if not is_judge else None
            try:
                result = fn(*args, **kwargs)
                if started:
                    emit(agent, "done", _short_result(result), place)
                return result
            except Exception as exc:
                if started:
                    emit(agent, "error", f"Hata: {type(exc).__name__}", place)
                raise
            finally:
                if token is not None:
                    _current_agent.reset(token)

    wrapper._office_wrapped = True  # type: ignore[attr-defined]
    if is_cm:
        setattr(cls, method_name, classmethod(wrapper))
    elif is_sm:
        setattr(cls, method_name, staticmethod(wrapper))
    else:
        setattr(cls, method_name, wrapper)


def _wrap_generator(module) -> None:
    """Gemini soru üretimi çağrısını, onu çağıran ajanın 'soru yazıyor' adımı olarak yayınlar."""
    original = getattr(module, "generate_questions_smart", None)
    if original is None or getattr(original, "_office_wrapped", False):
        return

    @functools.wraps(original)
    async def generate_wrapper(*args, **kwargs):
        names = ["exam_type", "subject", "topic", "difficulty", "question_count"]
        info = dict(zip(names, args))
        info.update({k: kwargs[k] for k in names if k in kwargs})
        agent = _current_agent.get() or "NightlyPoolSynthesizer"
        emit(
            agent,
            "step",
            f"{info.get('question_count', '?')} soru yazıyorum: {info.get('exam_type', '')} "
            f"{info.get('subject', '')} · {info.get('topic', '')}",
            "desk",
            writing=True,
        )
        return await original(*args, **kwargs)

    generate_wrapper._office_wrapped = True  # type: ignore[attr-defined]
    module.generate_questions_smart = generate_wrapper


def install() -> None:
    """Ajan sınıflarını ve veritabanı olaylarını ofis yayınına bağlar (bir kez)."""
    global _installed
    if _installed:
        return
    try:
        from app.services import ai_agent_service as svc
        from app.models import AIAgentActivity, QuestionBank

        for cls_name, method_name, place, text in WATCHED:
            cls = getattr(svc, cls_name, None)
            if cls is not None:
                _wrap(cls, method_name, cls_name, place, text)
        _wrap_generator(svc)

        @event.listens_for(QuestionBank, "after_insert")
        def _on_question_insert(mapper, connection, target):  # noqa: ANN001
            agent = _current_agent.get() or "NightlyPoolSynthesizer"
            if agent not in AGENT_KEYS:
                agent = "NightlyPoolSynthesizer"
            with _lock:
                _state[agent]["today_count"] += 1
            emit(
                agent,
                "bank",
                f"Bankaya eklendi: {target.exam_type} {target.subject} · {target.topic}",
                "archive",
                exam_type=str(target.exam_type or ""),
                subject=str(target.subject or ""),
            )

        @event.listens_for(AIAgentActivity, "after_insert")
        def _on_activity_insert(mapper, connection, target):  # noqa: ANN001
            agent = target.agent_name if target.agent_name in AGENT_KEYS else "AutonomousCoordinator"
            emit(agent, "step", target.summary or target.action or "Kayıt düştü", None, report=True)

        _installed = True
        emit("AutonomousCoordinator", "step", "Ajan ofisi yayına başladı", "desk")
    except Exception as exc:  # pragma: no cover - yalnızca kurulum güvenliği
        print(f"[AjanOfisi] Kurulum atlandı: {exc}")
