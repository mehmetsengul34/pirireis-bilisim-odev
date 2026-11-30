# -*- coding: utf-8 -*-
"""Ajan Ofisi uç noktaları: anlık görüntü ve canlı olay akışı (Server-Sent Events)."""

import asyncio
import json
from datetime import datetime, timedelta

from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.responses import StreamingResponse
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.auth import get_current_user, oauth2_scheme, require_teacher
from app.database import SessionLocal, get_db
from app.models import AIAgentActivity, QuestionBank, User
from app.services import agent_office

router = APIRouter(prefix="/api/exams/agents/office", tags=["agent-office"])


def _bank_stats(db: Session) -> dict:
    by_type = dict(
        db.query(QuestionBank.exam_type, func.count(QuestionBank.id)).group_by(QuestionBank.exam_type).all()
    )
    since = datetime.utcnow() - timedelta(hours=24)
    last_24h = db.query(func.count(QuestionBank.id)).filter(QuestionBank.created_at >= since).scalar() or 0
    return {
        "total": int(sum(by_type.values())),
        "by_type": {str(k or "Diğer"): int(v) for k, v in by_type.items()},
        "last_24h": int(last_24h),
    }


@router.get("/snapshot")
def office_snapshot(current_user: User = Depends(require_teacher), db: Session = Depends(get_db)):
    """Ofis açılırken: ajan listesi, anlık durumları, son olaylar, son raporlar ve banka sayıları."""
    activities = db.query(AIAgentActivity).order_by(AIAgentActivity.created_at.desc()).limit(20).all()
    return {
        "agents": agent_office.AGENTS,
        "states": agent_office.agent_states(),
        "events": agent_office.recent_events(60),
        "last_event_id": agent_office.last_event_id(),
        "bank": _bank_stats(db),
        "activities": [
            {
                "agent": a.agent_name,
                "summary": a.summary,
                "status": a.status,
                "questions_affected": a.questions_affected,
                "created_at": a.created_at.isoformat() + "Z" if a.created_at else None,
            }
            for a in activities
        ],
    }


def _authorize_teacher(token: str) -> None:
    """Akış uzun sürdüğü için veritabanı oturumu yalnızca yetki kontrolü süresince açık tutulur."""
    db = SessionLocal()
    try:
        user = get_current_user(token=token, db=db)
        require_teacher(current_user=user)
    finally:
        db.close()


@router.get("/stream")
async def office_stream(request: Request, after: int = 0, token: str = Depends(oauth2_scheme)):
    """Ajan olaylarını canlı yayınlar. İstemci Authorization başlığıyla fetch akışı kullanır."""
    try:
        _authorize_teacher(token)
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Yetkisiz")

    async def generator():
        last_id = after
        idle = 0.0
        yield "retry: 3000\n\n"
        while True:
            if await request.is_disconnected():
                break
            batch = agent_office.events_after(last_id)
            if batch:
                for ev in batch:
                    last_id = ev["id"]
                    yield f"id: {ev['id']}\nevent: office\ndata: {json.dumps(ev, ensure_ascii=False)}\n\n"
                idle = 0.0
            else:
                idle += 0.5
                if idle >= 15:
                    idle = 0.0
                    yield ": ping\n\n"
            await asyncio.sleep(0.5)

    return StreamingResponse(
        generator(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no", "Connection": "keep-alive"},
    )
