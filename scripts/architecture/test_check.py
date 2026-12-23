"""治理自测：使用临时样例，不改应用源码或基线。"""

import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import check


class ArchitectureTests(unittest.TestCase):
    def test_identity_not_count(self):
        old = ['FE-001', 'a', 'b', 'x', 'type', 1]
        new = ['FE-001', 'a', 'c', 'x', 'type', 1]
        self.assertEqual(list(check.compare([old], [new])), [('移除', old), ('新增', new)])
        moved = old[:-1] + [9]
        self.assertEqual(list(check.compare([old], [moved])), [])
        self.assertEqual(list(check.compare([old], [old, moved])), [('加深或变更', moved)])
        value = old[:-2] + ['value', 9]
        self.assertEqual(list(check.compare([old], [value])), [('移除', old), ('加深或变更', value)])

    def test_cycles_exclude_type_and_lazy(self):
        edges = [('a', 'b', 'x', 'value', 1), ('b', 'c', 'y', 'value', 2)]
        for kind in ('type', 'lazy', 'unknown'):
            self.assertFalse(list(check.cycle_edges(edges + [('c', 'a', 'z', kind, 3)])))
        self.assertEqual(len(list(check.cycle_edges(edges + [('c', 'a', 'z', 'value', 3)]))), 3)

    def test_typescript_resolution(self):
        files = {
            'frontend/app/api.ts': 'export type T = string; export const x = 1;',
            'frontend/features/f.ts': 'import { type T, x as y } from "@/app/api"; import("../app/api");',
            'frontend/components/ui/widget.ts': 'export * from "../../features/f";',
            'frontend/lib/index.ts': 'export { x } from "../app/api"; import "./missing";',
        }
        with tempfile.TemporaryDirectory() as folder:
            for path, text in files.items():
                dest = Path(folder, path)
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_text(text)
            Path(folder, 'frontend/tsconfig.json').write_text(json.dumps({
                'compilerOptions': {'paths': {'@/*': ['./*']}, 'moduleResolution': 'bundler'}}))
            raw = subprocess.check_output(['node', str(check.ROOT / 'scripts/architecture/frontend.mjs')],
                                          cwd=folder, input=json.dumps(list(files)).encode())
        result = [(rule, symbol, kind) for rule, _, _, symbol, kind, _ in check.frontend(json.loads(raw))]
        self.assertCountEqual(result, [('FE-001', 'T', 'type'), ('FE-001', 'x', 'value'),
                                       ('FE-001', '*', 'lazy'), ('FE-002', 'x', 'value'),
                                       ('FE-003', '*', 'value'), ('UNRESOLVED', '*', 'unknown')])

    def test_backend_rules(self):
        files = {'__init__': '', 'main': 'import app.admin.router', 'extra': '', 'admin/router': '',
                 'files/ops': 'def run():\n from ..billing.credits import _entry as debit\n import app.admin.router',
                 'billing/credits': 'from app.model_catalog.x import quote', 'model_catalog/x': '',
                 'billing/usage': 'from .credits import _entry\nfrom app.missing import foo'}
        with tempfile.TemporaryDirectory() as folder, patch.object(check, 'ROOT', Path(folder)):
            paths = []
            for name, text in files.items():
                path = 'backend/app/' + name + '.py'
                dest = Path(folder, path)
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_text(text)
                paths.append(path)
            self.assertCountEqual([row[0] for row in check.backend(paths)],
                                  ['BE-001', 'BE-002', 'BE-003', 'BE-004', 'UNRESOLVED'])
