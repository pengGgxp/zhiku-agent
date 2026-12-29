class Rejected(Exception):
    """上游明确确认未生成、未计费。"""


class Expired(Rejected):
    """上游确认已注册的声音失效。"""
