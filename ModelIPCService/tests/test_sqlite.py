# -*- coding: utf-8 -*-
"""
db/sqlite.py —— 三个 DB 函数

★ 全程用临时库 ★
  模块里 DB_PATH / LOCAL_DB_PATH 是从 utils.config 导进来的模块级名字，
  这里 monkeypatch 成本测试自己的临时文件 —— 绝不碰真实数据。
"""

import json
import sqlite3

import pytest

import db.sqlite as sqlite_mod


@pytest.fixture()
def dbs(tmp_path, monkeypatch):
    """造两个临时库：messages（registered_groups）+ local-users（users）"""
    messages = tmp_path / 'messages.db'
    users = tmp_path / 'local-users.db'

    conn = sqlite3.connect(messages)
    conn.execute('CREATE TABLE registered_groups (jid TEXT PRIMARY KEY, is_main INTEGER)')
    conn.execute("INSERT INTO registered_groups VALUES ('main1', 1)")
    conn.execute("INSERT INTO registered_groups VALUES ('sub1', 0)")
    conn.commit()
    conn.close()

    conn = sqlite3.connect(users)
    conn.execute('CREATE TABLE users (id TEXT PRIMARY KEY, wizard_data TEXT)')
    conn.execute(
        "INSERT INTO users VALUES ('u1', ?)",
        (json.dumps({'agents': {'agent-a': {'name': '甲'}}}),),
    )
    conn.execute("INSERT INTO users VALUES ('u2', '这不是 JSON')")  # 坏数据：应被跳过
    conn.commit()
    conn.close()

    monkeypatch.setattr(sqlite_mod, 'DB_PATH', str(messages))
    monkeypatch.setattr(sqlite_mod, 'LOCAL_DB_PATH', str(users))
    return messages, users


def test_check_is_main_agent(dbs):
    assert sqlite_mod.check_is_main_agent('main1') is True
    assert sqlite_mod.check_is_main_agent('sub1') is False
    assert sqlite_mod.check_is_main_agent('不存在') is False


def test_get_user_id_by_agent_jid(dbs):
    assert sqlite_mod.get_user_id_by_agent_jid('agent-a') == 'u1'
    assert sqlite_mod.get_user_id_by_agent_jid('没这个 agent') is None


def test_get_user_id_skips_broken_json(dbs):
    # u2 的 wizard_data 不是 JSON → 应该跳过它而不是抛错
    assert sqlite_mod.get_user_id_by_agent_jid('随便什么') is None


def test_update_user_wizard_data_merges_and_keeps_existing(dbs):
    _, users = dbs
    ok = sqlite_mod.update_user_wizard_data('u1', 'agent-x', {'claude': '你好'})
    assert ok is True

    conn = sqlite3.connect(users)
    data = json.loads(conn.execute("SELECT wizard_data FROM users WHERE id='u1'").fetchone()[0])
    conn.close()

    # 新 agent 写进去了
    assert data['agents']['agent-x'] == {'claude': '你好'}
    # ★ 原有的 agent 不能被冲掉 ★
    assert data['agents']['agent-a'] == {'name': '甲'}
