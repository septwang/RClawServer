# -*- coding: utf-8 -*-
"""utils/validator.py —— 文件夹名校验（防路径遍历）"""

import pytest

from utils.validator import is_valid_group_folder


@pytest.mark.parametrize('name', ['yanjingge', 'a-b_c.d', 'A1', 'x' * 255])
def test_accepts_valid_folders(name):
    assert is_valid_group_folder(name) is True


@pytest.mark.parametrize(
    'name',
    [
        '',                 # 空
        '.hidden',          # 点开头（隐藏目录）
        '..',               # 上级目录
        '../etc',           # 路径遍历
        'a/../../b',        # 路径遍历
        'a/b',              # 含斜杠
        'a\\b',             # 含反斜杠
        'a b',              # 空格
        '中文目录',          # 非 ASCII
        'x' * 256,          # 超长
    ],
)
def test_rejects_invalid_folders(name):
    assert is_valid_group_folder(name) is False


def test_rejects_non_string():
    assert is_valid_group_folder(None) is False
    assert is_valid_group_folder(123) is False  # type: ignore[arg-type]
