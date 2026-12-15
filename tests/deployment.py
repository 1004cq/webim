"""Check the SAM build output and hosting settings locally, without AWS API calls."""
import unittest
from pathlib import Path

import yaml


def config(path):
    return yaml.safe_load((Path(__file__).resolve().parents[1] / path).read_text())


class LaunchSettings(unittest.TestCase):
    def test_sam_output(self):
        template = config("signaling/.aws-sam/build/template.yaml")
        resources = template["Resources"]
        for table in ("Rooms", "Connections"):
            ttl = resources[table]["Properties"]["TimeToLiveSpecification"]
            self.assertEqual(ttl["AttributeName"], "expiresAt")
            self.assertIs(ttl["Enabled"], True)
        stage = resources["Stage"]["Properties"]
        self.assertIs(stage["DefaultRouteSettings"]["DataTraceEnabled"], False)
        for settings in stage.get("RouteSettings", {}).values():
            self.assertIs(settings.get("DataTraceEnabled", False), False)
        url = template["Outputs"]["WebSocketUrl"]["Value"]["Fn::Sub"]
        self.assertTrue(url.startswith("wss://${Socket}."))
        self.assertTrue(url.endswith("/" + stage["StageName"]))

    def test_billing_alarm(self):
        alarm = config("infra/billing-alarm.yaml")["Resources"]["BillingAlarm"]["Properties"]
        self.assertEqual(alarm["Namespace"], "AWS/Billing")
        self.assertEqual(alarm["MetricName"], "EstimatedCharges")
        self.assertEqual(alarm["Dimensions"], [{"Name": "Currency", "Value": "USD"}])
        self.assertEqual(alarm["Threshold"], {"Ref": "ThresholdUSD"})
        self.assertEqual(alarm["AlarmActions"], [{"Ref": "AlarmTopicArn"}])

    def test_amplify(self):
        build = config("amplify.yml")["frontend"]
        self.assertIn("bash scripts/amplify-build.sh", build["phases"]["build"]["commands"])
        self.assertEqual(build["artifacts"]["baseDirectory"], "frontend/dist")
        rule = config("customHttp.yml")["customHeaders"][0]
        self.assertEqual(rule["pattern"], "**/*")
        headers = {h["key"].lower(): h["value"] for h in rule["headers"]}
        self.assertIn("max-age=31536000", headers["strict-transport-security"])
        self.assertEqual(headers["referrer-policy"], "no-referrer")
        self.assertEqual(headers["x-content-type-options"], "nosniff")
        self.assertIn("frame-ancestors 'none'", headers["content-security-policy"])


if __name__ == "__main__":
    unittest.main()
