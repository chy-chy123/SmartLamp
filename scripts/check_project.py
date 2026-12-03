from pathlib import Path
import py_compile
import sys

ROOT = Path(__file__).resolve().parents[1]
for import_path in (ROOT / ".deps", ROOT):
    if import_path.is_dir() and str(import_path) not in sys.path:
        sys.path.insert(0, str(import_path))
import serial.tools.list_ports


def check_python_syntax(path):
    """Compile a Python file without executing it."""
    py_compile.compile(str(path), doraise=True)
    print(f"OK syntax: {path.relative_to(ROOT)}")


def check_required_files():
    """Verify the frozen v2.0 contracts and runnable PC application files."""
    required = [
        "requirements.txt",
        "requirements-server.txt",
        "wsgi.py",
        "backend/cloud_api.py",
        "backend/cloud_gateway.py",
        "backend/device_registry.py",
        "firmware/esp32_micropython/main.py",
        "firmware/esp32_micropython/config.example.py",
        "tests/test_cloud_hub.py",
        "deploy/ubuntu24/install.sh",
        "deploy/ubuntu24/smartlamp.service",
        "deploy/ubuntu24/nginx-smartlamp.conf",
        "deploy/ubuntu24/DEPLOY_ALIYUN.md",
        "docs/V2_系统架构与协议冻结.md",
        "docs/V2_硬件架构与完整BOM清单.md",
        "app.py",
        "backend/__init__.py",
        "backend/api.py",
        "backend/config_store.py",
        "backend/protocol.py",
        "backend/pid_sim.py",
        "backend/device_link.py",
        "backend/gesture_engine.py",
        "backend/security.py",
        "backend/state.py",
        "templates/index.html",
        "static/js/smartlamp.js",
    ]
    for item in required:
        path = ROOT / item
        if not path.exists():
            raise FileNotFoundError(item)
        print(f"OK file: {item}")


def show_serial_status():
    """Report detected serial ports without requiring connected hardware."""
    ports = list(serial.tools.list_ports.comports())
    if not ports:
        print("WARN no serial ports detected; demo_mode is available")
        return
    for port in ports:
        print(f"Detected port: {port.device} | {port.description} | {port.hwid}")


def main():
    """Run lightweight project checks from one command."""
    check_required_files()
    for name in ("app.py", "wsgi.py", "firmware/esp32_micropython/main.py",
                 "firmware/esp32_micropython/config.example.py", "tests/test_cloud_hub.py"):
        check_python_syntax(ROOT / name)
    for path in sorted((ROOT / "backend").glob("*.py")):
        check_python_syntax(path)
    show_serial_status()


if __name__ == "__main__":
    main()
