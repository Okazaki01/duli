import { spawn, execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
const python = String.raw`
import io,sys,zipfile,stat,json,posixpath,re
import xml.etree.ElementTree as E
kind=sys.argv[1]
main={'docx':'word/document.xml','pptx':'ppt/presentation.xml','xlsx':'xl/workbook.xml'}[kind]
limit=24*1024*1024
def check(v):
 if not v: raise ValueError()
try:
 raw=sys.stdin.buffer.read(limit+1);check(len(raw)<=limit)
 z=zipfile.ZipFile(io.BytesIO(raw));valid_override=False;items=z.infolist();check(0<len(items)<=2048);names=set();expanded=0;text=[]
 for i in items:
  n=i.filename.rstrip('/');low=n.lower();check(n and not n.startswith('/') and '\\' not in n and ':' not in n and all(x not in ('','.','..') for x in n.split('/')) and low not in names);names.add(low)
  check(not (i.flag_bits&1) and not stat.S_ISLNK(i.external_attr>>16))
  expanded+=i.file_size;check(expanded<=64*1024*1024 and i.file_size<=12*1024*1024 and i.file_size<=max(4096,i.compress_size*150))
  check(not any(x in low for x in ('vbaproject','/embeddings/','/activex/','externallinks','/customui/')))
  check(i.is_dir() or low.endswith(('.xml','.rels','.png','.jpg','.jpeg','.gif','.webp','.bmp','.tiff')))
 check(main in names and '[content_types].xml' in names)
 for i in items:
  if not i.filename.lower().endswith(('.xml','.rels')):continue
  data=z.read(i);check(b'<!DOCTYPE' not in data.upper() and b'<!ENTITY' not in data.upper());check(b'\x00' not in data)
  root=E.fromstring(data)
  if i.filename==main:check(root.tag=={'docx':'{http://schemas.openxmlformats.org/wordprocessingml/2006/main}document','pptx':'{http://schemas.openxmlformats.org/presentationml/2006/main}presentation','xlsx':'{http://schemas.openxmlformats.org/spreadsheetml/2006/main}workbook'}[kind])
  for el in root.iter():
   tag=el.tag.rsplit('}',1)[-1]
   check(tag.lower() not in ('script','oleobject','control','altchunk','instrtext','fldsimple','f','connection','externalreference'))
   if tag=='Override' and el.attrib.get('PartName')=='/'+main:
    valid_override=el.attrib.get('ContentType')=='application/vnd.openxmlformats-officedocument.'+{'docx':'wordprocessingml.document.main+xml','pptx':'presentationml.presentation.main+xml','xlsx':'spreadsheetml.sheet.main+xml'}[kind]
   for attr,val in el.attrib.items():
    if attr.rsplit('}',1)[-1].lower() in ('href','src','target'):check(not val.startswith(('//',chr(92))) and not re.match(r'^[a-z]+:',val,re.I))
   check(el.attrib.get('TargetMode','').lower()!='external')
   if tag=='Relationship':
    tp=el.attrib.get('Type','').lower();target=el.attrib.get('Target','')
    check(not any(x in tp for x in ('oleobject','activex','attachedtemplate','vbaproject','externallink')) and not re.match(r'^[a-z]+:',target,re.I) and not target.startswith('//'))
   if i.filename=='[Content_Types].xml':check(not any(x in el.attrib.get('ContentType','').lower() for x in ('macroenabled','vba','activex','oleobject')))
   wanted=i.filename==main or (kind=='pptx' and re.match(r'^ppt/slides/slide\d+\.xml$',i.filename)) or (kind=='xlsx' and (i.filename=='xl/sharedStrings.xml' or i.filename.startswith('xl/worksheets/')))
   if wanted and tag in ('t','v') and el.text and len(text)<240: text.append(el.text[:160])
 data=z.read('[Content_Types].xml');mime={'docx':b'wordprocessingml.document.main+xml','pptx':b'presentationml.presentation.main+xml','xlsx':b'spreadsheetml.sheet.main+xml'}[kind];check(mime in data)
 check(valid_override)
 print(json.dumps({'accepted':True,'text':' '.join(text)[:6000]},ensure_ascii=True))
except Exception: print('{"accepted":false}')
`;
const image =
  "python@sha256:b18b261e1b4974b4f321451ad5251ded85abb22c2b8b262da527dda1d031ab30";
let active = 0;
export async function inspectOffice(
  name: string,
  reason: string,
  size: number,
  open: () => Promise<AsyncIterable<Uint8Array>>,
): Promise<{ accepted: boolean; text: string }> {
  const ext = name.split(".").pop()?.toLowerCase(),
    deny = { accepted: false, text: "" };
  if (
    reason !== "uninspected-container" ||
    !ext ||
    !["docx", "pptx", "xlsx"].includes(ext) ||
    size > 24 * 1024 ** 2 ||
    active >= 2 ||
    process.env.DULI_OFFICE_SANDBOX === "off"
  )
    return deny;
  const docker =
      process.env.DULI_DOCKER_CLI ??
      (process.platform === "win32"
        ? join(
            process.env.LOCALAPPDATA ?? "",
            "Programs/DockerDesktop/resources/bin/docker.exe",
          )
        : "docker"),
    id = "duli-inspect-" + randomUUID();
  active++;
  const child = spawn(
    docker,
    [
      "run",
      "--rm",
      "-i",
      "--pull=never",
      "--name",
      id,
      "--label",
      "duli.inspection=" + id,
      "--network",
      "none",
      "--user",
      "1000:1000",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--pids-limit",
      "16",
      "--memory",
      "192m",
      "--memory-swap",
      "192m",
      "--cpus",
      "0.5",
      "--read-only",
      "--log-driver",
      "none",
      image,
      "python",
      "-I",
      "-B",
      "-c",
      python,
      ext,
    ],
    { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] },
  );
  let out = "",
    timed = false;
  const timer = setTimeout(() => {
    timed = true;
    child.kill();
    execFile(
      docker,
      ["kill", id],
      { windowsHide: true, timeout: 3500 },
      () => {},
    );
  }, 16000);
  try {
    const exit = new Promise<boolean>((done) => {
      child.once("error", () => done(false));
      child.once("close", (n) => done(n === 0));
    });
    child.stdout.on("data", (b) => {
      if (out.length < 65536) out += b.toString("utf8");
    });
    const written = (async () => {
      try {
        await pipeline(Readable.from(await open()), child.stdin);
        return true;
      } catch {
        return false;
      }
    })();
    const [success, sent] = await Promise.all([exit, written]);
    if (!success || !sent || timed) return deny;
    const v = JSON.parse(out);
    return v.accepted === true && typeof v.text === "string"
      ? { accepted: true, text: v.text.slice(0, 6000) }
      : deny;
  } catch {
    return deny;
  } finally {
    clearTimeout(timer);
    active--;
  }
}
