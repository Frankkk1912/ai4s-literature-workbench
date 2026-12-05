"""Check the review DOCX package with independent ZIP and XML readers."""

from pathlib import PurePosixPath
import sys
from xml.etree import ElementTree as ET
from zipfile import ZipFile


PACKAGE = "http://schemas.openxmlformats.org/package/2006"
OFFICE = "http://schemas.openxmlformats.org/officeDocument/2006"
WORD = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"

with ZipFile(sys.argv[1]) as archive:
    names = archive.namelist()
    assert len(names) == len(set(names)), "Duplicate package parts"
    assert archive.testzip() is None, "ZIP member failed its CRC check"
    parts = {
        name: ET.fromstring(archive.read(name))
        for name in names if name.endswith((".xml", ".rels"))
    }

manifest = parts["[Content_Types].xml"]
assert manifest.tag == f"{{{PACKAGE}/content-types}}Types"
defaults = {child.attrib["Extension"]: child.attrib["ContentType"]
            for child in manifest.findall(f"{{{PACKAGE}/content-types}}Default")}
overrides = {child.attrib["PartName"]: child.attrib["ContentType"]
             for child in manifest.findall(f"{{{PACKAGE}/content-types}}Override")}
assert defaults["rels"] == "application/vnd.openxmlformats-package.relationships+xml"
for name, kind, tag in [
    ("word/document.xml", "wordprocessingml.document.main", f"{{{WORD}}}document"),
    ("word/styles.xml", "wordprocessingml.styles", f"{{{WORD}}}styles"),
    ("docProps/custom.xml", "custom-properties", f"{{{OFFICE}/custom-properties}}Properties"),
]:
    assert overrides[f"/{name}"] == f"application/vnd.openxmlformats-officedocument.{kind}+xml"
    assert parts[name].tag == tag
assert parts["word/document.xml"].find(f"{{{WORD}}}body/{{{WORD}}}p") is not None

for name, base, required in [
    ("_rels/.rels", PurePosixPath(), {"officeDocument": "word/document.xml", "custom-properties": "docProps/custom.xml"}),
    ("word/_rels/document.xml.rels", PurePosixPath("word"), {"styles": "word/styles.xml"}),
]:
    root = parts[name]
    assert root.tag == f"{{{PACKAGE}/relationships}}Relationships"
    links = root.findall(f"{{{PACKAGE}/relationships}}Relationship")
    assert len({link.attrib["Id"] for link in links}) == len(links)
    targets = {
        link.attrib["Type"]: str(base / link.attrib["Target"])
        for link in links if link.get("TargetMode") != "External"
    }
    assert set(targets.values()) <= set(names), f"Missing relationship target for {name}"
    for relation, target in required.items():
        assert targets[f"{OFFICE}/relationships/{relation}"] == target
