"""Build a public, metadata-only acknowledgement inventory. Run on the release workstation.
Usage: python scripts/build-public-credits.py WEBSITE RELEASE_INPUTS
RELEASE_INPUTS contains native/native-credits.json, native/notices and the read-only
deployment snapshots tmp/{weknora-package-lock.json,docreader.json,weknora-go.txt,caddy-build.txt}.
"""
import argparse, json, re, zipfile
from pathlib import Path
from email.parser import BytesParser
from urllib.parse import quote
import yaml

a=argparse.ArgumentParser();a.add_argument('website',type=Path);a.add_argument('inputs',type=Path);args=a.parse_args()
w=args.website;inp=args.inputs;root=Path(__file__).resolve().parents[1]
dst=w/'src/frontend/public/assets/credits';dst.mkdir(parents=True,exist_ok=True)
def read(p):return json.loads(p.read_text('utf-8-sig'))
groups=[];known={}
def group(name,items):
    groups.append({'group':name,'items':sorted(items,key=lambda x:(x['name'].casefold(),x.get('version','')))})
def pkg(name,version,license=None,ecosystem='npm'):
    if ecosystem=='npm':url='https://www.npmjs.com/package/'+quote(name,safe='/@.-')
    elif ecosystem=='pypi':url='https://pypi.org/project/'+quote(name) +'/'
    else:url='https://pkg.go.dev/'+quote(name,safe='/.-')
    return {k:v for k,v in dict(name=name,version=version,license=license,url=url).items() if v}
def lock(file,label):
    out={}
    for location,meta in read(file)['packages'].items():
        if 'node_modules/' not in location or meta.get('link') or meta.get('private'):continue
        n=meta.get('name') or location.split('node_modules/')[-1];v=meta.get('version');lic=meta.get('license')
        if not v:continue
        if lic:known[(n,v)]=lic
        out[(n,v)]=pkg(n,v,lic)
    if out:group(label,out.values())
for f,label in [
 ('package-lock.json','独砺工作区 · npm 锁定依赖（含构建与测试）'),
 ('apps/zhiheng/harness-component/package-lock.json','DSH 执行组件 · npm 锁定依赖'),
 ('apps/zhiheng/code-component/package-lock.json','代码编译组件 · npm 锁定依赖'),
 ('services/api/deployment/package-lock.json','账号服务 · npm 锁定依赖'),
 ('services/knowledge/embedding/package-lock.json','嵌入服务 · npm 锁定依赖'),
 ('services/api/deployment/admin-web/package-lock.json','管理后台 · npm 锁定依赖')]:lock(root/f,label)
lock(inp/'tmp/weknora-package-lock.json','WeKnora 原生网页 · 对应上游版本锁定依赖')
website=yaml.safe_load((w/'pnpm-lock.yaml').read_text('utf8'));pn={}
for f in (w/'node_modules/.pnpm').glob('*/node_modules/*/package.json'):
    meta=read(f);pn[(meta.get('name'),meta.get('version'))]=meta.get('license')
for f in (w/'node_modules/.pnpm').glob('*/node_modules/@*/*/package.json'):
    meta=read(f);pn[(meta.get('name'),meta.get('version'))]=meta.get('license')
out=[]
for k in website['packages']:
    n,v=k.rsplit('@',1);lic=pn.get((n,v)) or known.get((n,v))
    if isinstance(lic,dict):lic=lic.get('type')
    out.append(pkg(n,v,lic))
group('独砺官网 · pnpm 锁定依赖（含可选平台包）',out)
release=root/'软件本体（成品）/独砺-0.71.2-DSH工作台/win-unpacked/resources/THIRD_PARTY_NOTICES.txt'
matches=re.findall(r'^([^\s]+) ([^\s]+)\nDeclared license: (.+)$',release.read_text('utf8'),re.M)
assert len(matches)>50
group('Windows 桌面应用 · npm 随包声明',[pkg(n,v,lic) for n,v,lic in matches])
def pylic(expr,short,classifiers):
    if expr:return expr
    c=next((s for s in classifiers if s and s not in ('OSI Approved','License')),None)
    if c:return c
    if short and len(short)<90 and re.search(r'\b(license|MIT|BSD|Apache|GPL|MPL|ISC|PSF|Unlicense)\b',short,re.I) and not ('Copyright' in short or '\n' in short):return short
for folder,label in [('deeptutor-1.7.4','DeepTutor 课堂 · 按需配置的 Python 环境'),('wiki-laya','Laya 复核 · 可选 Python 环境')]:
    out=[]
    for f in (Path.home()/'.duli/runtimes'/folder/'Lib/site-packages').glob('*.dist-info/METADATA'):
        m=BytesParser().parsebytes(f.read_bytes(),headersonly=True);cs=[c.split(' :: ')[-1] for c in m.get_all('Classifier',[]) if c.startswith('License ::')]
        out.append(pkg(m['Name'],m['Version'],pylic(m.get('License-Expression'),m.get('License'),cs),'pypi'))
    assert out;group(label,out)
group('WeKnora 公共库文档解析 · 已安装的 Python 发行包',[pkg(x['name'],x['version'],pylic(None,x['license'],x['classifiers']),'pypi') for x in read(inp/'tmp/docreader.json') if x['name']])
group('证书与域名维护工具 · 锁定 Python 依赖',[pkg(n,v,None,'pypi') for n,v in re.findall(r'^([\w.-]+)==([^\s]+)',(root/'services/api/deployment/certificates/requirements.lock').read_text(),re.M)])
for f,lab in [('caddy-build.txt','公网网关 Caddy · 二进制 Go 模块'),('weknora-go.txt','香港 WeKnora 服务 · 二进制 Go 模块')]:
    out=[]
    for s in (inp/'tmp'/f).read_text('utf-8-sig').splitlines():
        parts=s.strip().split()
        if len(parts)>=3 and parts[0]=='dep':out.append(pkg(parts[1],parts[2],None,'go'))
    assert out;group(lab,out)
native=read(inp/'native/native-credits.json')
# The upstream lock also contains build-only packages. Keep those without listing its production closure twice.
production={(x['name'],x.get('version')) for g in native if '上游前端锁定的生产依赖' in g['group'] for x in g['items']}
for g in groups:
    if g['group'].startswith('WeKnora 原生网页'):
        g['items']=[x for x in g['items'] if (x['name'],x.get('version')) not in production]
        g['group']='WeKnora 原生网页 · 其余构建与锁定依赖'
for g in native:group(g['group'],g['items'])
if (inp/'additional.json').exists():
    for g in read(inp/'additional.json'):group(g['group'],g['items'])
registry=read(inp/'tmp/npm-licenses.json') if (inp/'tmp/npm-licenses.json').exists() else {}
for g in groups:
    for x in g['items']:
        if not x.get('license') and x.get('url','').startswith('https://www.npmjs.com/package/') and x.get('version'):
            lic=registry.get(x['name']+'@'+x['version'])
            if lic:x['license']=lic
# Do not expose install locations, private repositories or user profile information.
for g in groups:
    for x in g['items']:
        for key in x:
            assert key in ['name','version','license','url'],key
            assert not re.search(r'(?:[A-Za-z]:\\|file://|/home/|/Users/|sk-proj-|BEGIN PRIVATE KEY)',str(x[key]),re.I),x['name']
        assert x.get('url','https://').startswith(('https://','http://'))
data={'release':'0.71.2','groups':groups}
(dst/'inventory.json').write_text(json.dumps(data,ensure_ascii=False,separators=(',',':'))+'\n','utf8')
with zipfile.ZipFile(dst/'distribution-notices.zip','w',zipfile.ZIP_DEFLATED,strict_timestamps=False) as z:
    z.write(release,'desktop/THIRD_PARTY_NOTICES.txt')
    z.write(root/'assets/models/bge-small-zh-v1.5/LICENSE-FlagEmbedding','models/LICENSE-FlagEmbedding.txt')
    added=set()
    def write_legal(base,prefix):
        for legal in base.iterdir():
            if not legal.is_file() or not re.fullmatch(r'(?i)(licen[cs]e|notice|copying)([-._][a-z0-9.-]+)?',legal.name):continue
            name=prefix+'/'+legal.name
            if name not in added:
                z.write(legal,name);added.add(name)
    for f in list((w/'node_modules/.pnpm').glob('*/node_modules/*/package.json'))+list((w/'node_modules/.pnpm').glob('*/node_modules/@*/*/package.json')):
        meta=read(f);n=meta.get('name');v=meta.get('version')
        if n and v and n+'@'+v in website['packages']:
            write_legal(f.parent,'website/npm/'+n+'/'+v)
    for folder in ('deeptutor-1.7.4','wiki-laya'):
        for f in (Path.home()/'.duli/runtimes'/folder/'Lib/site-packages').glob('*.dist-info'):
            write_legal(f,'python/'+folder+'/'+f.name)
            if (f/'licenses').is_dir():
                for legal in (f/'licenses').rglob('*'):
                    if legal.is_file() and legal.suffix.lower() in ('','.txt','.md','.rst','.license'):
                        z.write(legal,'python/'+folder+'/'+f.name+'/'+legal.relative_to(f).as_posix())
    for f in sorted((inp/'native/notices').rglob('*')):
        if f.is_file():z.write(f,'native/'+f.relative_to(inp/'native/notices').as_posix())
print([(g['group'],len(g['items'])) for g in groups],sum(len(g['items']) for g in groups))
