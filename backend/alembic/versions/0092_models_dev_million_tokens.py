"""等值调整 models.dev 关联模型当前 Chat 基准售价的计量单位。"""
from decimal import Decimal, InvalidOperation

from alembic import op
import sqlalchemy as sa

revision = "0092_models_dev_million_tokens"
down_revision = "0091_supplier_archive"
branch_labels = depends_on = None

# 原先已按百万计价的条目与本次转换后的条目不可区分。
RESTORE_BACKUP_REQUIRED = True

CHAT_FIELDS = ("input_tokens", "cached_input_tokens", "output_tokens")
CATALOG = sa.table("catalog_models", sa.column("id", sa.Uuid()),
                   sa.column("source_key", sa.String()), sa.column("version", sa.Integer()),
                   sa.column("prices", sa.JSON()), sa.column("source_metadata", sa.JSON()))


def _convert(price, location):
    if (not isinstance(price, dict) or price.get("unit") != "tokens" or
            type(price.get("unit_size")) is not int or price["unit_size"] != 1000):
        return price
    raw = price.get("credits_per_unit")
    if raw is None:
        return price
    try:
        value = Decimal(str(raw))
        if not value.is_finite() or not 0 <= value <= Decimal("2147483.647"):
            raise ValueError
        # 每千 Token 乘 1000 后，仍须在现有费率上限和四位小数精度内。
        if value != value.quantize(Decimal("0.0000001")):
            raise ValueError
    except (InvalidOperation, ValueError) as exc:
        raise RuntimeError(f"models.dev 价格无法等值转换为每百万 Token：{location}；"
                           "超出价格上限或四位小数精度，迁移未完成。") from exc
    result = value.quantize(Decimal("0.0000001")).scaleb(3)
    return {**price, "unit_size": 1_000_000,
            "credits_per_unit": format(result.normalize(), "f") if result else "0"}


def _convert_chat(prices, location):
    result = prices.copy()
    nested = prices.get("chat") or {}
    for field in CHAT_FIELDS:
        key = f"llm_{field}"
        if nested.get(field):
            # 优先级与运行时一致；隐藏于活跃条目下的旧字段不在这次迁移的范围。
            result["chat"] = {**result["chat"], field: _convert(nested[field], f"{location}.chat.{field}")}
        elif key in prices:
            result[key] = _convert(prices[key], f"{location}.{key}")
    return result


def upgrade():
    db = op.get_bind()
    if db.dialect.name == "postgresql":
        # 防止旧进程在读取和写回之间更新或插入定价；普通读查询不受阻。
        db.execute(sa.text("LOCK TABLE catalog_models IN SHARE ROW EXCLUSIVE MODE"))
    rows = db.execute(sa.select(CATALOG).where(CATALOG.c.source_key.is_not(None))).mappings().all()
    for row in rows:
        metadata = row["source_metadata"] or {}
        if metadata.get("source") != "models.dev":
            continue
        prices = _convert_chat(row["prices"], f"{row['source_key']} ({row['id']}).prices")
        imported = metadata.get("imported_prices")
        if imported is not None:
            # 对照旧导入与当前价格分别等值变换，不能用对照覆盖人工调价。
            metadata = {**metadata, "imported_prices": _convert_chat(imported, f"{row['source_key']} ({row['id']}).imported_prices")}
        if prices != row["prices"] or metadata != row["source_metadata"]:
            db.execute(CATALOG.update().where(CATALOG.c.id == row["id"]).values(
                prices=prices, source_metadata=metadata, version=CATALOG.c.version + 1))


def downgrade():
    raise RuntimeError("无法区分原有百万报价与已迁移报价；如需回滚，请恢复迁移前的数据库备份。")
