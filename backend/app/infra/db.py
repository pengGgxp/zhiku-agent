from datetime import datetime

from sqlalchemy import DateTime, create_engine, event, inspect, select
from sqlalchemy.orm import DeclarativeBase, Mapped, Session as SQLAlchemySession, mapped_column
from sqlalchemy.orm import sessionmaker as sqlalchemy_sessionmaker, with_loader_criteria

from app.infra.config import get_settings


class Base(DeclarativeBase):
    pass


class SupplierArchive:
    deleted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


@event.listens_for(SQLAlchemySession, "do_orm_execute")
def _exclude_archived_suppliers(state):
    if (state.is_orm_statement and state.is_select and not state.is_column_load
            and not state.execution_options.get("include_deleted")):
        state.statement = state.statement.options(with_loader_criteria(
            SupplierArchive, lambda row: row.deleted_at.is_(None), include_aliases=True,
            propagate_to_loaders=False,
        ))


class Session(SQLAlchemySession):
    def get(self, entity, ident, **kwargs):
        mapper = inspect(entity, raiseerr=False)
        options = kwargs.get("execution_options") or {}
        if mapper is None or not issubclass(mapper.class_, SupplierArchive) or options.get("include_deleted"):
            return super().get(entity, ident, **kwargs)

        model = mapper.class_
        key = self.identity_key(model, ident.get("id") if isinstance(ident, dict) else ident,
                                identity_token=kwargs.get("identity_token"))
        cached = self.identity_map.get(key)
        if cached is not None:
            # 即使尚未 flush，也不能用锁定读取或 populate_existing 抹去这次归档。
            pending = inspect(cached).attrs.deleted_at.history
            if pending.added and pending.added[0] is not None:
                return None

        row = super().get(entity, ident, **kwargs)
        if row is None or row.deleted_at is not None:
            return None
        if row is cached and not kwargs.get("populate_existing") and kwargs.get("with_for_update") in (None, False):
            # get 可能直接命中 identity map，不触发查询事件。只确认可见性，不覆盖本事务中的其他修改。
            with self.no_autoflush:
                visible = self.scalar(select(model.id).where(model.id == row.id, model.deleted_at.is_(None)),
                                      bind_arguments=kwargs.get("bind_arguments"))
            if visible is None:
                return None
        return row


def sessionmaker(*args, **kwargs):
    return sqlalchemy_sessionmaker(*args, class_=Session, **kwargs)


engine = create_engine(get_settings().database_url, pool_pre_ping=True)
SessionLocal = sessionmaker(bind=engine, autoflush=False, autocommit=False)


def get_db():
    session = SessionLocal()
    try:
        yield session
    finally:
        session.close()


def init_db() -> None:
    from app import models  # noqa: F401
    from app import storage_models  # noqa: F401

    Base.metadata.create_all(bind=engine)
