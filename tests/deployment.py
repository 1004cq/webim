"""Check the SAM build output and hosting settings locally, without AWS API calls."""
import re
import struct
import unittest
from html.parser import HTMLParser
from pathlib import Path

import yaml


def config(path):
    return yaml.safe_load((Path(__file__).resolve().parents[1] / path).read_text())


class PageMetadata(HTMLParser):
    def __init__(self):
        super().__init__()
        self.tags = {}

    def handle_starttag(self, tag, attrs):
        if tag == "meta":
            attrs = dict(attrs)
            key = attrs.get("property") or attrs.get("name")
            if key:
                self.tags[key] = attrs.get("content")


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
        self.assertEqual(headers["x-frame-options"], "DENY")
        directives = [part.split() for part in headers["content-security-policy"].split(";") if part.strip()]
        policy = {key: set(values) for key, *values in directives}
        self.assertEqual(len(policy), len(directives))
        for key in ("default-src", "script-src-elem", "style-src", "base-uri", "form-action"):
            self.assertEqual(policy[key], {"'self'"})
        self.assertEqual(policy["script-src"], {"'self'", "'wasm-unsafe-eval'"})
        for key in ("script-src-attr", "object-src", "frame-ancestors", "frame-src", "worker-src", "manifest-src"):
            self.assertEqual(policy[key], {"'none'"})
        endpoint = "wss://signal.cq.je/signal"
        steps = config(".github/workflows/security.yml")["jobs"]["release-check"]["steps"]
        release = next(step for step in steps if step.get("run") == "bash scripts/amplify-build.sh")
        self.assertEqual(release["env"]["WEBIM_SIGNAL_URL"], endpoint)
        self.assertEqual(policy["connect-src"], {"'self'", endpoint,
            "wss://1pn9t9eneb.execute-api.ap-northeast-1.amazonaws.com/prod"})
        for feature in ("camera", "microphone", "display-capture", "geolocation", "usb", "payment"):
            self.assertIn(feature + "=()", headers["permissions-policy"].split(", "))
        self.assertEqual(policy["img-src"], {"'self'", "blob:", "data:"})
        self.assertEqual(policy["media-src"], {"'self'", "blob:"})

    def test_share_preview(self):
        # Link preview crawlers read the initial HTML without executing WebAssembly.
        dist = Path(__file__).resolve().parents[1] / "frontend/dist"
        parser = PageMetadata()
        parser.feed((dist / "index.html").read_text().split("</head>")[0])
        meta = parser.tags
        self.assertEqual(meta["og:url"], "https://webim.cq.je/")
        self.assertEqual(meta["og:title"], "webim · Private chat")
        self.assertTrue(meta["og:description"])
        self.assertEqual(meta["twitter:card"], "summary_large_image")
        for key in ("title", "description", "image", "image:alt"):
            self.assertEqual(meta["twitter:" + key], meta["og:" + key])
        self.assertEqual(meta["og:image"], meta["og:url"] + "share-ink.png")
        self.assertEqual(meta["og:image:type"], "image/png")
        png = (dist / "share-ink.png").read_bytes()
        self.assertTrue(png.startswith(b"\x89PNG\r\n\x1a\n"))
        size = struct.unpack_from(">II", png, 16)
        self.assertEqual(size, (1200, 630))
        self.assertEqual(size, (int(meta["og:image:width"]), int(meta["og:image:height"])))

    def test_pages_headers(self):
        dist = Path(__file__).resolve().parents[1] / "frontend/dist"
        lines = (dist / "_headers").read_text().splitlines()
        self.assertEqual(lines[0], "/*")
        expected = config("customHttp.yml")["customHeaders"][0]["headers"]
        self.assertEqual(lines[1:], [f"  {h['key']}: {h['value']}" for h in expected])

    def test_release_scripts(self):
        # Check Trunk and wasm-bindgen output as well as the hand-written JS.
        dist = Path(__file__).resolve().parents[1] / "frontend/dist"
        html = (dist / "index.html").read_text()
        for markup in [html, *(svg.read_text() for svg in dist.glob("*.svg"))]:
            self.assertNotRegex(markup, r"(?i)<style\b|\s(?:style|on[a-z]+)\s*=")
        scripts = re.findall(r"<script\b([^>]*)>(.*?)</script>", html, re.I | re.S)
        self.assertTrue(scripts)
        for attrs, body in scripts:
            self.assertFalse(body.strip())
            src = re.search(r'\bsrc="/([\w.-]+\.js)"', attrs)
            self.assertIsNotNone(src)
            self.assertTrue((dist / src[1]).is_file())
        for path in dist.rglob("*.js"):
            with self.subTest(script=path.name):
                self.assertNotRegex(
                    path.read_text(),
                    r"\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b"
                    r"|\b(?:eval|new\s+Function|document\.write|import)\s*\("
                    r"""|\bcreateElement\s*\(\s*['"]script['"]""",
                )


if __name__ == "__main__":
    unittest.main()
