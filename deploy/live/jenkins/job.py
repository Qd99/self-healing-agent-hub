"""Print Jenkins create-job XML for healing-hub-release, without contacting Jenkins."""
import argparse
from pathlib import Path
from xml.etree import ElementTree as ET

NAME = "healing-hub-release"
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("name", nargs="?", default=NAME, choices=[NAME])
parser.parse_args()

job = ET.Element("flow-definition", plugin="workflow-job")
ET.SubElement(job, "description").text = f"{NAME} | Hub 运行包校验、同源冒烟与归档"
ET.SubElement(job, "keepDependencies").text = "false"
properties = ET.SubElement(job, "properties")
ET.SubElement(properties, "org.jenkinsci.plugins.workflow.job.properties.DisableConcurrentBuildsJobProperty")
parameters = ET.SubElement(properties, "hudson.model.ParametersDefinitionProperty")
definitions = ET.SubElement(parameters, "parameterDefinitions")
for name in ("SOURCE_SHA", "TREE_SHA", "BUNDLE_SHA"):
    parameter = ET.SubElement(definitions, "hudson.model.StringParameterDefinition")
    ET.SubElement(parameter, "name").text = name
    ET.SubElement(parameter, "defaultValue").text = ""
    ET.SubElement(parameter, "trim").text = "false"

definition = ET.SubElement(job, "definition", {
    "class": "org.jenkinsci.plugins.workflow.cps.CpsFlowDefinition",
    "plugin": "workflow-cps",
})
script = Path(__file__).with_name("Jenkinsfile").read_text(encoding="utf-8")
ET.SubElement(definition, "script").text = script
ET.SubElement(definition, "sandbox").text = "true"
ET.SubElement(job, "triggers")
ET.SubElement(job, "disabled").text = "false"
ET.indent(job)
print(ET.tostring(job, encoding="unicode"))
