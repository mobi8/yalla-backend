"""Register the DEV ChottuLink Integration Key without passing it as a CLI argument."""
import getpass
import json
import subprocess
import sys
import tempfile

AWS = ["aws", "--profile", "yalla-dev", "--region", "ap-south-1", "--no-cli-pager"]

account = subprocess.run(AWS + ["sts", "get-caller-identity", "--query", "Account", "--output", "text"],
                         check=True, capture_output=True, text=True).stdout.strip()
if account != "533266967583":
    sys.exit("Unexpected AWS account for yalla-dev.")

if not sys.stdin.isatty():
    sys.exit("Run this command from an interactive terminal.")
key = getpass.getpass("ChottuLink API Integration Key (hidden): ").strip()
if not key.startswith("c_api_") or len(key) <= len("c_api_") or any(ch.isspace() for ch in key):
    sys.exit("Enter the API Integration Key from the ChottuLink dashboard.")
payload = json.dumps({
    "Name": "/yalla/dev/chottulink/integration-key",
    "Type": "SecureString",
    "Value": key,
    "Overwrite": True,
})
# AWS CLI may read its JSON input more than once. A private file can be reopened.
with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8") as request:
    request.write(payload)
    request.flush()
    result = subprocess.run(
        AWS + ["ssm", "put-parameter", "--cli-input-json", "file://" + request.name],
        capture_output=True, text=True,
    )

if result.returncode:
    # AWS errors may echo inputs. Emit only a fixed diagnostic.
    if "AccessDenied" in result.stderr:
        for action in ("ssm:PutParameter", "kms:Encrypt", "kms:GenerateDataKey"):
            if action.lower() in result.stderr.lower():
                sys.exit(f"AWS denied SecureString registration ({action}).")
        sys.exit("AWS denied SecureString registration (denied action was not identified).")
    if "ParamValidation" in result.stderr or "ValidationException" in result.stderr:
        sys.exit("AWS CLI or SSM rejected the request parameters.")
    sys.exit(f"SecureString registration failed (AWS CLI exit {result.returncode}).")
print("DEV ChottuLink Integration Key registered.")
