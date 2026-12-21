echo "🐍 开始初始化 LanceDB 模板数据库"
cd ..
source ModelIPCService/.venv/bin/activate
python3 lancedb_template/initLanceDB.py
