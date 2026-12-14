import sys,zipfile,io
e,bad=sys.argv[1:];dst=io.BytesIO()
main={'docx':'word/document.xml','pptx':'ppt/presentation.xml','xlsx':'xl/workbook.xml'}[e]
mime={'docx':'wordprocessingml.document.main+xml','pptx':'presentationml.presentation.main+xml','xlsx':'spreadsheetml.sheet.main+xml'}[e]
with zipfile.ZipFile(dst,'w',zipfile.ZIP_DEFLATED) as z:
 z.writestr('[Content_Types].xml','<Types><Override PartName="/'+main+'" ContentType="application/vnd.openxmlformats-officedocument.'+mime+'"/></Types>')
 ns={'docx':'wordprocessingml','pptx':'presentationml','xlsx':'spreadsheetml'}[e];el={'docx':'document','pptx':'presentation','xlsx':'workbook'}[e]
 z.writestr(main,'<'+el+' xmlns="http://schemas.openxmlformats.org/'+ns+'/2006/main"><t>DULI synthetic preview</t>'+('<f>WEBSERVICE()</f>' if bad=='formula' else '')+'</'+el+'>')
 if bad=='external':z.writestr('_rels/.rels','<Relationships><Relationship TargetMode="External" Target="https://example.invalid"/></Relationships>')
 if bad=='traversal':z.writestr('../escape.xml','x')
 if bad=='bomb':z.writestr('word/padding.xml',' '*1000000)
sys.stdout.buffer.write(dst.getvalue())
