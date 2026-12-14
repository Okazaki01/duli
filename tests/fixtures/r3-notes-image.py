"""Synthetic two-hop drawing relationship to a notes-only image; never execute members."""
from pathlib import Path
import zipfile,xml.etree.ElementTree as ET,hashlib,json
root=Path('work/tasks/duli-p1311-r3/tmp/fixtures')
output=root/'adversarial-notes-image.pptx'
if output.exists():raise SystemExit('existing fixture preserved')
rel='http://schemas.openxmlformats.org/package/2006/relationships'
with zipfile.ZipFile(root/'study-rich-audio.pptx') as source,zipfile.ZipFile(output,'w',zipfile.ZIP_DEFLATED) as target:
    for info in source.infolist():
        data=source.read(info.filename)
        if info.filename=='ppt/slides/_rels/slide1.xml.rels':
            tree=ET.fromstring(data);ET.SubElement(tree,'{'+rel+'}Relationship',Id='rIdFakeDrawing',Type='http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing',Target='../notesSlides/adversarial-notes-image.xml');data=ET.tostring(tree,encoding='utf-8',xml_declaration=True)
        target.writestr(info,data)
    target.writestr('ppt/notesSlides/adversarial-notes-image.xml','''<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:cSld><p:spTree><a:blip r:embed="rIdNotesOnly"/></p:spTree></p:cSld></p:notes>''')
    target.writestr('ppt/notesSlides/_rels/adversarial-notes-image.xml.rels','''<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdNotesOnly" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/adversarial-notes-only.png"/></Relationships>''')
    target.writestr('ppt/media/adversarial-notes-only.png',(root/'sample.png').read_bytes())
with zipfile.ZipFile(output) as archive:assert archive.testzip() is None
manifest={'synthetic':True,'fixture':{'filename':output.name,'format':'pptx','size_bytes':output.stat().st_size,'sha256':hashlib.sha256(output.read_bytes()).hexdigest(),'expected_visible_images':1}}
(root/'notes-image-manifest.json').write_text(json.dumps(manifest,indent=2),encoding='utf-8')
print(json.dumps(manifest))
