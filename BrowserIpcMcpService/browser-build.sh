#!/bin/bash
# ============================================================
# build-browser-mcp.sh - 打包 BrowserIpcMcpService 为独立二进制
# ============================================================

set -e

tput civis
trap 'tput cnorm' EXIT

echo "=========================================="
echo "🔨 RClaw 浏览器 MCP 桥接服务 打包脚本"
echo "=========================================="

OS="$(uname -s)"
case "$OS" in
    Linux*)     PLATFORM="linux";;
    Darwin*)    PLATFORM="macos";;
    *)          echo "❌ 不支持的系统: $OS"; exit 1;;
esac

echo "📡 检测到系统: $PLATFORM"


echo "🧹 清理旧输出目录..."
rm -rf ../dist/browser-mcp-service
rm -rf build/

cat > /tmp/build_mcp_two_phase.py << 'PYEOF'
import subprocess
import sys
import os
import time
from tqdm import tqdm

FINAL_SIZE = 24 * 1000 * 1000

def get_dist_size():
    dist_dir = "../dist/browser-mcp-service"
    if not os.path.exists(dist_dir):
        return 0
    total = 0
    for root, dirs, files in os.walk(dist_dir):
        for f in files:
            filepath = os.path.join(root, f)
            if os.path.islink(filepath):
                continue
            try:
                total += os.path.getsize(filepath)
            except:
                pass
    return min(total, FINAL_SIZE)

cmd = [
    sys.executable, "-m", "PyInstaller",
    "--onedir",
    "--name", "browser-mcp-service",
    "--distpath", "../dist",
    "--log-level=ERROR",
    "--add-data", "ipc:ipc",
    "--add-data", "utils:utils",
    "main.py"
]

p = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

moon_frames = "🌕" "🌖" "🌗" "🌘" "🌑" "🌒" "🌓" "🌔"
i = 0
dist_dir = "../dist/browser-mcp-service"

while p.poll() is None and not os.path.exists(dist_dir):
    frame = moon_frames[i % len(moon_frames)]
    print(f"\r⏳ 正在收集依赖... {frame}", end="", flush=True)
    i += 1
    time.sleep(0.08)

if os.path.exists(dist_dir):
    print("\r✅ 依赖收集完成，开始编译...                    ")
    with tqdm(total=FINAL_SIZE, desc="编译进度", unit="B", unit_scale=True, ncols=80, leave=False) as pbar:
        last_size = 0
        while p.poll() is None:
            try:
                current_size = get_dist_size()
                if current_size > last_size:
                    pbar.update(current_size - last_size)
                    last_size = current_size
            except:
                pass
            time.sleep(0.5)
        try:
            current_size = get_dist_size()
            if current_size > last_size:
                pbar.update(current_size - last_size)
        except:
            pass
    print()
else:
    while p.poll() is None:
        frame = moon_frames[i % len(moon_frames)]
        print(f"\r⏳ 正在打包... {frame}", end="", flush=True)
        i += 1
        time.sleep(0.08)

p.wait()

if p.returncode == 0:
    print("✅ 打包成功！")
else:
    print(f"❌ 打包失败，退出码: {p.returncode}")

sys.exit(p.returncode)
PYEOF

echo "🐍 开始打包..."
source .venv/bin/activate
python /tmp/build_mcp_two_phase.py
rm /tmp/build_mcp_two_phase.py

cd ..

echo ""
echo "📁 输出位置: $(pwd)/dist/browser-mcp-service"
echo "📏 大小: $(du -sh $(pwd)/dist/browser-mcp-service | cut -f1)"

echo "🧹 清理中间文件..."
cd BrowserIpcMcpService
rm -rf build/ *.spec
find . -name "*.pyc" -delete
find . -name "__pycache__" -type d -exec rm -rf {} + 2>/dev/null || true
cd ..

echo "✅ 完成"
