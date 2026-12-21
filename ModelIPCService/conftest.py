# -*- coding: utf-8 -*-
"""
pytest 引导：把服务根目录加入 sys.path

这样 tests/ 下的测试可以直接 `import utils.validator` / `import db.sqlite`，
不用在每个测试文件里重复 sys.path 操作。
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
