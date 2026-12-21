# -*- coding: utf-8 -*-
"""utils/env.py —— .env 读写（get_env_value / update_env_file）"""

import os

from utils.env import get_env_value, update_env_file


def test_get_returns_none_when_file_missing(tmp_path):
    assert get_env_value(str(tmp_path / 'nope.env'), 'JWT_SECRET') is None


def test_get_returns_none_when_key_missing(tmp_path):
    f = tmp_path / '.env'
    f.write_text('OTHER=1\n', encoding='utf-8')
    assert get_env_value(str(f), 'JWT_SECRET') is None


def test_get_reads_value_and_ignores_comments(tmp_path):
    f = tmp_path / '.env'
    f.write_text('# 注释\nJWT_SECRET=abc123\nOTHER=x\n', encoding='utf-8')
    assert get_env_value(str(f), 'JWT_SECRET') == 'abc123'


def test_get_keeps_equals_sign_in_value(tmp_path):
    f = tmp_path / '.env'
    f.write_text('TOKEN=a=b=c\n', encoding='utf-8')
    assert get_env_value(str(f), 'TOKEN') == 'a=b=c'


def test_update_creates_file_and_appends_new_key(tmp_path):
    f = tmp_path / '.env'
    assert update_env_file(str(f), 'JWT_SECRET', 'new-secret') is True
    assert os.path.exists(f)
    assert get_env_value(str(f), 'JWT_SECRET') == 'new-secret'


def test_update_replaces_existing_key(tmp_path):
    f = tmp_path / '.env'
    f.write_text('JWT_SECRET=old\nKEEP=1\n', encoding='utf-8')
    assert update_env_file(str(f), 'JWT_SECRET', 'new') is True
    content = f.read_text(encoding='utf-8')
    assert 'JWT_SECRET=new' in content
    assert 'JWT_SECRET=old' not in content
    assert 'KEEP=1' in content          # 别的键不能被弄丢
