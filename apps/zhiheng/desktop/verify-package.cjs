const assert=require('node:assert/strict');
const {readFile}=require('node:fs/promises');
const {join}=require('node:path');
const {extractFile,listPackage}=require('@electron/asar');

module.exports=async context=>{
  const root=context.packager.projectDir;
  const archive=join(context.appOutDir,'resources/app.asar');
  const html=extractFile(archive,join('dist','index.html'));
  assert.ok(html.equals(await readFile(join(root,'dist/index.html'))),'PACKAGE_RENDERER_BUILD_CHANGED');
  const assets=[...html.toString().matchAll(/(?:src|href)="\/assets\/([^"?]+\.(?:js|css))"/g)].map(match=>match[1]);
  assert.ok(assets.length>=2,'PACKAGE_RENDERER_ASSETS_MISSING');
  for(const file of assets)assert.ok(extractFile(archive,join('dist/assets',file)).equals(await readFile(join(root,'dist/assets',file))),'PACKAGE_RENDERER_BUILD_CHANGED');
  const main=extractFile(archive,'main.cjs');
  assert.ok(main.equals(await readFile(join(root,'.desktop/main.cjs'))),'PACKAGE_MAIN_BUILD_CHANGED');
  const metadata=JSON.parse(extractFile(archive,'package.json').toString('utf8'));
  assert.equal(metadata.version,context.packager.appInfo.version,'PACKAGE_VERSION_MISMATCH');
  assert.ok(!listPackage(archive).some(path=>path.includes('publisher.dpapi.json')),'PACKAGE_PRIVATE_PUBLISHER_IDENTITY');
  console.log(JSON.stringify({status:'PACKAGE_CONTENTS_PASS',version:metadata.version,rendererAssets:assets.length}));
};
