"""Create local QA documents whose links do not target a real SSH host."""
from pathlib import Path

from docx import Document
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.opc.constants import RELATIONSHIP_TYPE as RT

base = Path(__file__).resolve().parent.parent / "fixtures"
links = {
    "Open test file": "http://127.0.0.1:45877/open#v=1&alias=pilot&path=%2Ftmp%2F%E4%B8%AD%E6%96%87%20report%20%231.md",
    "Open test folder": "http://127.0.0.1:45877/open#v=1&alias=pilot&path=%2Ftmp",
}

doc = Document()
doc.add_heading("DSH Remote Files — Link Test", 0)
doc.add_paragraph("These links use the placeholder SSH alias pilot. Without configuring SSH, verify that the desktop displays the correct alias and path before confirmation.")
for label, url in links.items():
    p = doc.add_paragraph()
    hyperlink = OxmlElement("w:hyperlink")
    hyperlink.set(qn("r:id"), p.part.relate_to(url, RT.HYPERLINK, is_external=True))
    run = p.add_run(label, "Hyperlink" if "Hyperlink" in doc.styles else None)
    run.underline = True
    hyperlink.append(run._r)
    p._p.append(hyperlink)

file = base / "external-link.docx"
doc.save(file)
reopened = Document(file)
assert {link.text: link.url for p in reopened.paragraphs for link in p.hyperlinks} == links
