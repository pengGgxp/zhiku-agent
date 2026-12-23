import ts from 'typescript';
import fs from 'node:fs';
import path from 'node:path';

// 只解析项目源文件，不加载应用或执行配置脚本。
const root = process.cwd();
const config = ts.readConfigFile('frontend/tsconfig.json', ts.sys.readFile);
if (config.error) throw new Error(config.error.messageText);
const files = new Set(JSON.parse(fs.readFileSync(0, 'utf8')));
const { options, errors } = ts.parseJsonConfigFileContent(
  { ...config.config, files: [...files].map(file => path.resolve(file)), include: [] },
  ts.sys, path.resolve('frontend'), {}, path.resolve('frontend/tsconfig.json'),
);
if (errors.length) throw new Error(errors[0].messageText);
const edges = [];
const cache = ts.createModuleResolutionCache(root, s => s, options);

for (const file of files) {
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  if (source.parseDiagnostics.length) throw new Error(`${file}: ${source.parseDiagnostics[0].messageText}`);

  function add(node, spec, kind, symbol) {
    const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    const name = spec && ts.isStringLiteralLike(spec) ? spec.text : null;
    if (name && /\.(css|scss|svg|png|jpg|json)$/.test(name)) return;
    const resolved = name && ts.resolveModuleName(name, path.resolve(file), options, ts.sys, cache).resolvedModule;
    const target = resolved && path.relative(root, resolved.resolvedFileName).split(path.sep).join('/');
    if (files.has(target)) edges.push([file, target, symbol, kind, line]);
    else if (!name || name.startsWith('.') || name.startsWith('@/') || (target && !resolved.isExternalLibraryImport)) {
      edges.push([file, name ?? '<动态表达式>', symbol, 'unknown', line]);
    }
  }

  function visit(n) {
    if (ts.isImportDeclaration(n) || (ts.isExportDeclaration(n) && n.moduleSpecifier)) {
      const clause = n.importClause;
      const bindings = clause?.namedBindings ?? n.exportClause;
      const kind = clause?.isTypeOnly || n.isTypeOnly ? 'type' : 'value';
      if (clause?.name) add(n, n.moduleSpecifier, kind, 'default');
      if (bindings?.elements?.length) {
        for (const item of bindings.elements) {
          add(item, n.moduleSpecifier, item.isTypeOnly ? 'type' : kind, (item.propertyName ?? item.name).text);
        }
      } else if (bindings || !clause?.name) add(n, n.moduleSpecifier, kind, '*');
    } else if (ts.isImportTypeNode(n)) {
      add(n, n.argument.literal, 'type', '*');
    } else if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
      add(n, n.arguments[0], 'lazy', '*');
    } else if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'require') {
      add(n, n.arguments[0], 'value', '*');
    }
    ts.forEachChild(n, visit);
  }
  visit(source);
}
process.stdout.write(JSON.stringify(edges));
