# -*- coding: utf-8 -*-
"""
云端配置常量 - RClaw-SaaS 专用

============================================================
与 RClaw-linux / RClaw-mac 的关键差异
============================================================

  本地版：
    - 加载 vector-models/ 下的 Qwen3-VL-Embedding 与 Qwen3.5 权重
    - 启动时用 hardware_detect 探测显存 / 内存，动态决定：
        device / precision / max_images / max_text_tokens / image_size_px
    - 因此配置是「运行时可变」的（RuntimeLimits 类）

  云端版（本文件）：
    - 不加载任何本地模型，embedding / vision 全部走阿里云百炼 HTTP 接口
    - 没有显存概念，限制来自服务端，因此配置是「常量」
    - 删除了 MODELS_DIR、RuntimeLimits、hardware_detect 相关的一切

  对应关系：
    本地 RuntimeLimits.max_images      → 云端 CLOUD_MAX_IMAGES（默认 10）
    本地 RuntimeLimits.image_size_px   → 云端 CLOUD_IMAGE_MAX_PX（默认 2048）
    本地 RuntimeLimits.max_text_tokens → 云端 CLOUD_MAX_TEXT_TOKENS
    本地 RuntimeLimits.device/precision → 无（云端 device 恒为 "cloud"）
"""

import os

# ============================================================
# 路径配置
# ============================================================

# 脚本运行目录（RClaw 根目录）
SCRIPT_DIR = os.getcwd()

# 数据存储目录（与主程序共用）
STORE_DIR = os.path.join(SCRIPT_DIR, 'store')
DATA_DIR = os.path.join(SCRIPT_DIR, 'data')

# 数据库路径
DB_PATH = os.path.join(STORE_DIR, 'messages.db')
LOCAL_DB_PATH = os.path.join(STORE_DIR, 'local-users.db')

# 群组目录
GROUPS_DIR = os.path.join(SCRIPT_DIR, 'groups')

# 根目录 .env 文件
ROOT_ENV = os.path.join(SCRIPT_DIR, '.env')


def ctrl_socket_path(service_type: str) -> str:
    """本地控制口路径（宿主用它发"取消/恢复"指令）

    模型服务按 service_type 分【两个进程】跑（embedding / vision），
    所以 socket 也按类型分开，避免两个进程抢同一个文件。
    """
    return os.path.join(DATA_DIR, 'run', f'model-{service_type}.sock')

# ============================================================
# 云端默认值
#   注意：这些常量是「代码兜底默认值」，实际取值优先由
#   utils/provider.py 从环境变量 / .env 读取后覆盖。
# ============================================================

# 默认模型
DEFAULT_EMBEDDING_MODEL = 'qwen3-vl-embedding'
DEFAULT_VISION_MODEL = 'qwen3.7-flash'

# 默认向量维度
#   必须与 lancedb_template 的表结构一致（见 lancedb_template/initLanceDB.py）
#   qwen3-vl-embedding 支持 2048，正好与模板对齐
DEFAULT_EMBEDDING_DIM = 2048

# 默认接口地址（北京区）。新加坡/国际区通过环境变量覆盖
#
# 重要：embedding 与 vision **都**走百炼的「原生」接口根
#       （即 dashscope SDK 的 base_http_api_url），不是 OpenAI 兼容根。
#
#           embedding → {base}/services/embeddings/multimodal-embedding/multimodal-embedding
#           vision    → {base}/services/aigc/multimodal-generation/generation
#
#       OpenAI 兼容根（/compatible-mode/v1）只服务 /chat/completions，
#       与本项目使用的 MultiModalConversation 不是同一条路由；
#       若把 vision 指向 compatible-mode，请求会拼成
#           /compatible-mode/v1/services/aigc/multimodal-generation/generation
#       该路径不存在，服务端返回 404。
#
#       因此这里只保留一个原生根默认值，vision 不再有独立的默认值。
DEFAULT_DASHSCOPE_NATIVE_BASE = 'https://dashscope.aliyuncs.com/api/v1'

# 云端请求超时（秒）
DEFAULT_CLOUD_TIMEOUT = 120.0

# 单请求图片数量上限（百炼 qwen3-vl-embedding 为 10）
DEFAULT_CLOUD_MAX_IMAGES = 10

# 图片最长边（像素）。本地版固定 1080p；云端算力充裕，放宽到 2048
DEFAULT_CLOUD_IMAGE_MAX_PX = 2048

# 单张图片大小上限（MB）—— 百炼接口硬限制
#   本地版限制 5MB；百炼多模态向量接口限制 10MB
#   注意：超限不会直接拒绝，ipc/handlers.py 会先缩放 + 逐档降 JPEG 质量，
#         压缩后仍超限才报错。
#         直接调 provider（绕过 handlers，如 initLanceDB.py）时，
#         providers/embedding.py 也会按同一上限兜底校验并抛出明确错误。
MAX_IMAGE_SIZE_MB = 10

# 图片 JPEG 压缩质量的初始档位（压缩仍超限时会逐档下调）
IMAGE_JPEG_QUALITY = 85

# 逐档下调的最低质量，低于它就不再降质量，改为继续缩小尺寸
IMAGE_JPEG_MIN_QUALITY = 40

# 文本 token 上限（仅 embed 使用）
#   本地版由显存决定（约 2000）；云端多模态向量模型单条文本上限远高于此
CLOUD_MAX_TEXT_TOKENS = 8000

# ============================================================
# 服务配置
# ============================================================

# IPC 轮询间隔（秒）
IPC_POLL_INTERVAL = 1

# ============================================================
# 视觉模型 System Instruction
# ============================================================
# 用于 vision 接口的预设系统指令
# Agent 不传 instruction 时，服务端自动使用此指令

DEFAULT_VISION_SYSTEM_INSTRUCTION = (
    "Your tasks include text extraction, redaction, and visual analysis. "
    "Follow the user's instructions exactly. "
    "Return ONLY the requested content. No explanations, no greetings, no extra text."
)
