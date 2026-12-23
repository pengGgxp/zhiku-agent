"""只读观测依赖边界；不加载业务包，不写基线。"""

import argparse
import ast
from collections import Counter, defaultdict
from importlib.util import resolve_name
import json
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[2]
BASE = Path(__file__).with_name('baseline.json')
ENTRIES = set('''__init__ executor_service main manage migrate_cos migrate_knowledge_originals
                 migrate_shared_resources migrate_storage models preview_gateway storage_models tasks'''.split())


def backend(files):
    """从相对和绝对导入还原 app 内部依赖，包括函数内延迟导入。"""
    modules = {p[8:-3].replace('/', '.').removesuffix('.__init__') for p in files}
    for file in files:
        module = file[8:-3].replace('/', '.')
        owner = module.split('.')[1]
        if module.count('.') == 1 and owner not in ENTRIES:
            yield 'BE-003', file, 'app', owner, 'file', 1
        tree = ast.parse((ROOT / file).read_text(encoding='utf-8-sig'), filename=file)
        for node in ast.walk(tree):
            if not isinstance(node, (ast.Import, ast.ImportFrom)):
                continue
            for alias in node.names:
                if isinstance(node, ast.Import):
                    target, symbol = alias.name, '*'
                else:
                    target = resolve_name('.' * node.level + (node.module or ''), module.rpartition('.')[0])
                    symbol = alias.name
                    if f'{target}.{symbol}' in modules:
                        target, symbol = f'{target}.{symbol}', '*'
                if not target.startswith('app.') and target != 'app':
                    continue
                dest = target.split('.')[1] if '.' in target else ''
                rule = None
                if target not in modules:
                    rule = 'UNRESOLVED'
                elif owner == dest:
                    continue
                elif dest == 'admin' and module != 'app.main':
                    rule = 'BE-001'
                elif symbol.startswith('_') or any(s.startswith('_') for s in target.split('.')[2:]):
                    rule = 'BE-002'
                elif {owner, dest} == {'model_catalog', 'billing'}:
                    rule = 'BE-004'
                if rule:
                    yield rule, file, target, symbol, 'import', node.lineno


def cycle_edges(edges):
    """仅收录在同步值导入图中有返回路径的边，不枚举所有环路。"""
    graph = defaultdict(set)
    for source, target, _, kind, _ in edges:
        if kind == 'value':
            graph[source].add(target)
    for source, targets in list(graph.items()):
        for target in targets:
            pending, seen = [target], set()
            while pending:
                item = pending.pop()
                if item == source:
                    yield source, target
                    break
                if item not in seen:
                    seen.add(item)
                    pending.extend(graph.get(item, ()))


def frontend(edges):
    cycles = set(cycle_edges(edges))
    for source, target, symbol, kind, line in edges:
        if kind == 'unknown':
            yield 'UNRESOLVED', source, target, symbol, kind, line
            continue
        if source.startswith('frontend/features/') and target.startswith('frontend/app/'):
            yield 'FE-001', source, target, symbol, kind, line
        if source.startswith('frontend/lib/') and target.startswith('frontend/app/'):
            yield 'FE-002', source, target, symbol, kind, line
        if source.startswith('frontend/components/ui/') and target.startswith(('frontend/features/', 'frontend/app/')):
            yield 'FE-003', source, target, symbol, kind, line
        if kind == 'value' and (source, target) in cycles:
            yield 'FE-004', source, target, symbol, kind, line


def scan():
    paths = subprocess.check_output(['git', 'ls-files', '-z', '--cached', '--others', '--exclude-standard',
                                     'backend/app', 'frontend/app', 'frontend/features', 'frontend/lib',
                                     'frontend/components'], cwd=ROOT).decode().split('\0')
    paths = sorted({p for p in paths if p and (ROOT / p).is_file()})
    js = [p for p in paths if p.startswith('frontend/') and p.endswith(('.tsx', '.ts'))]
    py = [p for p in paths if p.startswith('backend/') and p.endswith('.py')]
    if not js or not py:
        raise ValueError('扫描范围异常，无法生成观测结果')
    edges = json.loads(subprocess.check_output(['node', str(Path(__file__).with_name('frontend.mjs').resolve())],
                                             cwd=ROOT, input=json.dumps(js).encode()))
    return {'frontend': len(js), 'backend': len(py)}, sorted([*frontend(edges), *backend(py)])


def compare(previous, current):
    """行号用于定位，不参与身份判断；保留重复次数，避免等数量替换漏报。"""
    old, new = Counter(tuple(x[:-1]) for x in previous), Counter(tuple(x[:-1]) for x in current)
    added, removed = new - old, old - new
    pairs = {key[:3] for key in old}
    for label, counts, rows in [('移除', removed, previous), ('新增', added, current)]:
        # 同一依赖多次出现时，优先报告发生变化的行，而非已有位置。
        unchanged = {tuple(r) for r in (current if label == '移除' else previous)}
        rows = sorted(rows, key=lambda r: tuple(r) in unchanged)
        for row in rows:
            key = tuple(row[:-1])
            if counts[key]:
                counts[key] -= 1
                change = '加深或变更' if label == '新增' and key[:3] in pairs else label
                yield change, row


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--snapshot', action='store_true', help='输出候选快照到标准输出，不覆盖基线')
    args = parser.parse_args()
    sizes, rows = scan()
    if args.snapshot:
        print('{"schema":1,"rows":[')
        print(',\n'.join(json.dumps(row) for row in rows))
        print(']}')
        return
    base = json.loads(BASE.read_text(encoding='utf-8'))
    if base['schema'] != 1:
        raise ValueError('基线格式不匹配')
    changes = list(compare(base['rows'], rows))
    print('扫描文件', sizes, '观测项', dict(Counter(row[0] for row in rows)))
    for change, (rule, file, target, symbol, kind, line) in changes:
        print(f'{change} {rule} {file}:{line} -> {target} {symbol} ({kind})')
    print(f'增量记录 {len(changes)} 条；仅观测，不代表行为验收通过。')


if __name__ == '__main__':
    main()
