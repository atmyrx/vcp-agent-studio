import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const templatePath = path.join(__dirname, 'index.template.html');
const outDir = path.join(root, 'dist');
const outHtmlPath = path.join(outDir, 'app.html');

const bundled = await esbuild.build({
    entryPoints: [path.join(__dirname, 'src', 'app.js')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2020'],
    minify: true,
    write: false
});

const jsCode = bundled.outputFiles[0].text;
const template = fs.readFileSync(templatePath, 'utf8');
if (!template.includes('<!--APP_SCRIPT-->')) {
    throw new Error('Template missing <!--APP_SCRIPT--> placeholder');
}
const finalHtml = template.replace('<!--APP_SCRIPT-->', () => `<script>\n${jsCode}\n</script>`);

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(outHtmlPath, finalHtml, 'utf8');
console.log(`Built ${outHtmlPath} (${Buffer.byteLength(finalHtml, 'utf8')} bytes)`);
