"""按冻结的 Chat 计量版本生成互斥的结算用量。"""

from app.billing.catalog_prices import CACHE_CREATION, CHAT, context_band

INPUT = "llm_input_tokens"
READ = "llm_cached_input_tokens"
OUTPUT = "llm_output_tokens"


def _units(usage, field):
    value = usage.get(field)
    return value if type(value) is int and value >= 0 else None


def _creation(usage):
    total, five, hour = (_units(usage, CHAT[key]) for key in CACHE_CREATION)
    tiers = (five or 0) + (hour or 0)
    if total is not None and tiers > total:
        five = hour = None
        tiers = 0
    return total, five, hour, tiers


def context_input_tokens(usage):
    """返回用于价格分档的实测总输入，不影响结算用量。"""
    if "input" in (usage.get("estimated_fields") or ()) or usage.get("source") == "estimate":
        return None
    prompt = _units(usage, "prompt_tokens")
    if prompt is not None:
        return prompt
    ordinary = _units(usage, "input_tokens")
    if ordinary is None:
        return None
    total, _, _, tiers = _creation(usage)
    return ordinary + (_units(usage, "cached_input_tokens") or 0) + (total if total is not None else tiers)


def priced_parts(usage, prices, *, cache_read=True):
    """从同一轮总输入选定售价和成本档，不修改冻结表或历史。"""
    if usage.get("retry_failure"):
        return
    context_tokens = context_input_tokens(usage) if any(
        row.get("context_tiers") or row.get("cost_context_tiers") for row in prices.values()) else None
    for capability, units in billable_parts(usage, prices, cache_read=cache_read):
        price = prices[capability]
        if price.get("context_tiers") or price.get("cost_context_tiers"):
            price = {**price, "context_input_tokens": context_tokens}
            if price.get("context_tiers"):
                band = None if context_tokens is None else context_band(price["context_tiers"], context_tokens)
                price["sale_context_above_tokens"] = band["above_tokens"] if band else None
                if band:
                    price["credits_per_unit"] = price["sale_credits_per_unit"] = band["credits_per_unit"]
            if price.get("cost_context_tiers"):
                band = None if context_tokens is None else context_band(price["cost_context_tiers"], context_tokens)
                price["cost_context_above_tokens"] = band["above_tokens"] if band else None
                if band:
                    price["cost_credits_per_unit"] = band["credits_per_unit"]
        yield capability, units, price


def billable_parts(usage, prices, *, cache_read=True):
    """归一化的创建总量包含分档，只有剩余量走默认写价。"""
    total, five, hour, tiers = _creation(usage)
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
