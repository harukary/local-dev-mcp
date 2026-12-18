import base64
import io
import os
import stat
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

from unittest.mock import patch

from client import main, render_result, validate_call


class InlineMediaTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="muse-mcp-media-")
        self.addCleanup(self.temp.cleanup)
        self.output = Path(self.temp.name) / "result.bin"
        self.content = b"\x89PNG\r\n\x1a\nexample"
        self.encoded = base64.b64encode(self.content).decode("ascii")

    def result(self, item):
        return {"content": [{"type": "text", "text": "metadata only"}, item]}

    def test_writes_inline_image_to_a_private_new_file(self):
        response = self.result({"type": "image", "data": self.encoded, "mimeType": "image/png"})
        captured = io.StringIO()
        with redirect_stdout(captured):
            render_result(response, str(self.output))
        self.assertEqual(self.output.read_bytes(), self.content)
        self.assertEqual(stat.S_IMODE(self.output.stat().st_mode), 0o600)
        self.assertIn("metadata only", captured.getvalue())
        self.assertIn("Saved inline MCP media:", captured.getvalue())
        self.assertNotIn(self.encoded, captured.getvalue())

    def test_writes_embedded_resource_without_printing_base64(self):
        response = self.result({
            "type": "resource",
            "resource": {"uri": "local-dev-artifact://demo/example.bin", "mimeType": "application/octet-stream", "blob": self.encoded},
        })
        captured = io.StringIO()
        with redirect_stdout(captured):
            render_result(response, str(self.output))
        self.assertEqual(self.output.read_bytes(), self.content)
        self.assertIn("application/octet-stream", captured.getvalue())
        self.assertNotIn(self.encoded, captured.getvalue())

    def test_requires_explicit_output_for_binary_data(self):
        response = self.result({"type": "image", "data": self.encoded, "mimeType": "image/png"})
        with self.assertRaisesRegex(ValueError, "--output"):
            render_result(response)
        self.assertFalse(self.output.exists())

    def test_rejects_existing_destination_and_symlink(self):
        self.output.write_bytes(b"original")
        response = self.result({"type": "image", "data": self.encoded, "mimeType": "image/png"})
        with self.assertRaises(FileExistsError):
            render_result(response, str(self.output))
        self.assertEqual(self.output.read_bytes(), b"original")
        self.output.unlink()
        target = Path(self.temp.name) / "target"
        target.write_bytes(b"protected")
        self.output.symlink_to(target)
        with self.assertRaises((FileExistsError, OSError)):
            render_result(response, str(self.output))
        self.assertEqual(target.read_bytes(), b"protected")

    def test_rejects_invalid_payload_and_link_only_results(self):
        bad_base64 = self.result({"type": "image", "data": "not-base64", "mimeType": "image/png"})
        with self.assertRaisesRegex(ValueError, "base64"):
            render_result(bad_base64, str(self.output))
        link = self.result({"type": "resource_link", "uri": "local-dev-artifact://demo/file"})
        with self.assertRaisesRegex(ValueError, "Unsupported MCP media type"):
            render_result(link, str(self.output))
        self.assertFalse(self.output.exists())

    def test_rejects_tool_errors_and_output_without_media(self):
        with self.assertRaisesRegex(RuntimeError, "TOOL_UNAVAILABLE"):
            render_result({"isError": True, "content": [{"type": "text", "text": "TOOL_UNAVAILABLE"}]}, str(self.output))
        with self.assertRaisesRegex(ValueError, "did not return"):
            render_result({"content": [{"type": "text", "text": "text-only"}]}, str(self.output))
        self.assertFalse(self.output.exists())


class CallPreflightTests(unittest.TestCase):
    def test_browser_requires_the_original_handle(self):
        with self.assertRaisesRegex(ValueError, "BROWSER_CONTEXT_REQUIRED"):
            validate_call("browser.status", {"project_id": "alpha"})
        with self.assertRaisesRegex(ValueError, "BROWSER_CONTEXT_REQUIRED"):
            validate_call("browser.click", {"browser_context_id": "invalid"})
        validate_call("browser.start", {"project_id": "alpha"})
        validate_call("browser.status", {"project_id": "alpha", "browser_context_id": "b" + "a" * 32})

    def test_media_needs_output_but_metadata_and_text_do_not(self):
        for name in ("artifact.read", "image.read", "computer.screenshot", "mobile.screenshot"):
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, "--output"):
                validate_call(name, {})
        with self.assertRaisesRegex(ValueError, "--output"):
            validate_call("browser.click", {"browser_context_id": "b" + "a" * 32, "observe": "after"})
        validate_call("image.read", {"mode": "metadata"})
        validate_call("workspace.read", {"path": "README.md"})

    def test_invalid_calls_never_connect_or_download(self):
        with tempfile.TemporaryDirectory() as temp, patch("client.Client") as client:
            existing = Path(temp) / "existing.wav"
            existing.write_bytes(b"original")
            dangling = Path(temp) / "dangling.wav"
            dangling.symlink_to(Path(temp) / "missing.wav")
            cases = [
                ["browser.status", '{"project_id":"alpha"}'],
                ["artifact.read", '{"path":"audio.wav"}'],
                ["artifact.read", "{}", "--output", str(existing)],
                ["image.read", "{}", "--output", str(dangling)],
                ["artifact.read", "{}", "--output", str(Path(temp) / "missing" / "audio.wav")],
            ]
            for argv in cases:
                with self.subTest(argv=argv), patch("sys.argv", ["client.py", "call", *argv]):
                    with self.assertRaises(ValueError):
                        main()
            client.assert_not_called()
            self.assertEqual(existing.read_bytes(), b"original")
            self.assertTrue(dangling.is_symlink())
            validate_call("artifact.read", {}, str(Path(temp) / "new.wav"))

    def test_server_instructions_are_available(self):
        with patch("client.Client") as client, patch("sys.argv", ["client.py", "instructions"]):
            client.return_value.initialize.return_value = {"instructions": "Keep the browser context."}
            captured = io.StringIO()
            with redirect_stdout(captured):
                main()
            self.assertIn("Keep the browser context.", captured.getvalue())
            client.return_value.post.assert_not_called()


if __name__ == "__main__":
    unittest.main()
