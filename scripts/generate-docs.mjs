// Use the project's TypeScript inputs as entry points. TypeDoc 0.28's directory
// walker calls Minimatch.matchOne(), which was removed in minimatch 11.
import { relative } from 'node:path';
import { Application } from 'typedoc';
import ts from 'typescript';

const args = process.argv.slice(2);
if (args.length && (args[0] !== '--out' || args.length !== 2)) {
  throw new Error('Usage: npm run docs:generate -- [--out directory]');
}
const app = await Application.bootstrapWithPlugins(args.length ? { out: args[1] } : {});
const files = app.options.getFileNames();
const program = ts.createProgram(files, app.options.getCompilerOptions(app.logger));
const diagnostics = ts.getPreEmitDiagnostics(program);
if (diagnostics.length) app.logger.diagnostics(diagnostics);
if (!files.length || app.logger.hasErrors()) throw new Error('Cannot build the API reference.');
const entries = files.map(file => ({
  displayName: relative('src', file).replaceAll('\\', '/').replace(/\.ts$/, ''),
  sourceFile: program.getSourceFile(file),
  program,
}));
const project = app.converter.convert(entries);
app.validate(project);
if (!app.logger.hasErrors()) await app.generateOutputs(project);
if (app.logger.hasErrors()) process.exitCode = 1;
