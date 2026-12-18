"""按冻结的 Chat 计量版本生成互斥的结算用量。"""

from app.billing.catalog_prices import CACHE_CREATION, CHAT

INPUT = "llm_input_tokens"
READ = "llm_cached_input_tokens"
OUTPUT = "llm_output_tokens"


def _units(usage, field):
    value = usage.get(field)
    return value if type(value) is int and value >= 0 else None


def billable_parts(usage, prices, *, cache_read=True):
    """归一化的创建总量包含分档，只有剩余量走默认写价。"""
    total, five, hour = (_units(usage, CHAT[key]) for key in CACHE_CREATION)
    tiers = (five or 0) + (hour or 0)
    if total is not None and tiers > total:
        five = hour = None
        tiers = 0
    written = total if total is not None else tiers
    new_snapshot = all(key in prices for key in CACHE_CREATION)
    ordinary = _units(usage, "input_tokens")
    read = _units(usage, "cached_input_tokens")
    prompt = _units(usage, "prompt_tokens")
    if ordinary is None and prompt is not None and prompt >= written + (read or 0):
        ordinary = prompt - written - (read or 0)
    if not cache_read and not new_snapshot:
        ordinary = prompt
    elif ordinary is not None:
        ordinary += (written if not new_snapshot else 0) + ((read or 0) if not cache_read else 0)
    elif not cache_read and read is not None:
        ordinary = read
    if INPUT in prices and ordinary is not None:
        yield INPUT, ordinary
    if cache_read and READ in prices:
        if read is not None:
            yield READ, read
        elif not new_snapshot and ordinary is not None:
            # 旧费率快照保持原先的零量流水口径。
            yield READ, 0
    if new_snapshot:
        if total is not None and (total > tiers or (five is None and hour is None)):
            yield CACHE_CREATION[0], total - tiers
        for key, value in zip(CACHE_CREATION[1:], (five, hour)):
            if value is not None:
                yield key, value
    output = _units(usage, "completion_tokens")
    if OUTPUT in prices and output is not None:
        yield OUTPUT, output
