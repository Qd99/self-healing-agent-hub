"""python3 deploy/jenkins/job.py > healing-hub-verify.xml

Import the XML as healing-hub-verify with Jenkins create-job.
Requires Pipeline and Kubernetes plugins. No Jenkins connection is made here.
"""
from pathlib import Path
from xml.etree import ElementTree as ET

job = ET.Element("flow-definition", plugin="workflow-job")
ET.SubElement(job, "description").text = "healing-hub-verify | Hub main 手动验证与候选归档"
ET.SubElement(job, "keepDependencies").text = "false"
properties = ET.SubElement(job, "properties")
ET.SubElement(properties, "org.jenkinsci.plugins.workflow.job.properties.DisableConcurrentBuildsJobProperty")
definition = ET.SubElement(job, "definition", {
    "class": "org.jenkinsci.plugins.workflow.cps.CpsFlowDefinition",
    "plugin": "workflow-cps",
})
ET.SubElement(definition, "script").text = Path(__file__).with_name("Jenkinsfile").read_text(encoding="utf-8")
ET.SubElement(definition, "sandbox").text = "true"
ET.SubElement(job, "triggers")
ET.SubElement(job, "disabled").text = "false"
ET.indent(job)
print(ET.tostring(job, encoding="unicode"))
