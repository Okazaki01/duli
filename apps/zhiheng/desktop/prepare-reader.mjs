import {createRequire} from 'node:module';
import {resolve,dirname} from 'node:path';
import {mkdir,copyFile} from 'node:fs/promises';
const require=createRequire(import.meta.url);
const source=resolve(dirname(require.resolve('pdfjs-dist/package.json')),'wasm');
const target=resolve(import.meta.dirname,'../client/public/pdfjs/wasm');
await mkdir(target,{recursive:true});
// Use the existing PDF.js JavaScript decoders. Do not ship its optional document-script evaluator.
for(const name of ['jbig2_nowasm_fallback.js','openjpeg_nowasm_fallback.js','LICENSE_JBIG2','LICENSE_OPENJPEG','LICENSE_PDFJS_JBIG2','LICENSE_PDFJS_OPENJPEG'])await copyFile(resolve(source,name),resolve(target,name));
console.log('Prepared local PDF image decoders and notices.');
