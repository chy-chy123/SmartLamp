from pathlib import Path
import py_compile
import sys

import serial.tools.list_ports


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import app


def check_python_syntax(path):
    """Compile a Python file without executing it."""
    py_compile.compile(str(path), doraise=True)
    print(f"OK syntax: {path.relative_to(ROOT)}")


def check_required_files():
    """Verify the handoff files expected by the SmartLamp MVP are present."""
    required = [
        "README.md",
        "requirements.txt",
        "config/smartlamp_config.example.json",
        "config/README.md",
        "app.py",
        "templates/index.html",
        "firmware/f407_micropython/main.py",
        "firmware/f407_micropython/README.md",
        "firmware/esp32_micropython/main.py",
        "firmware/esp32_micropython/config.example.py",
        "firmware/esp32_micropython/README.md",
        "firmware/openmv/main.py",
        "firmware/openmv/README.md",
        "hardware/openscad/smartlamp_enclosure.scad",
        "docs/项目申报书优化稿.md",
        "docs/交付清单_文件设备连接.md",
        "docs/代码学习注释.md",
        "docs/BOM_采购清单.md",
        "docs/接线图_接口冻结.md",
        "docs/GPS防丢定位方案.md",
        "docs/演示脚本.md",
    ]
    for item in required:
        path = ROOT / item
        if not path.exists():
            raise FileNotFoundError(item)
        print(f"OK file: {item}")


def show_serial_status():
    """Print detected serial ports and the port selected by app.py."""
    ports = list(serial.tools.list_ports.comports())
    print(f"Selected serial port: {app.DEFAULT_SERIAL_PORT}")
    for port in ports:
        print(f"Detected port: {port.device} | {port.description} | {port.hwid}")


def main():
    """Run lightweight project checks from one command."""
    check_required_files()
    check_python_syntax(ROOT / "app.py")
    check_python_syntax(ROOT / "firmware/f407_micropython/main.py")
    check_python_syntax(ROOT / "firmware/esp32_micropython/main.py")
    check_python_syntax(ROOT / "firmware/openmv/main.py")
    show_serial_status()


if __name__ == "__main__":
    main()
