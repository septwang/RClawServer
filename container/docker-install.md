# Docker 安装步骤（通过 apt）

第1步：创建密钥目录
bash
sudo mkdir -p /etc/apt/keyrings
给 Docker 官方 GPG 密钥准备存放目录。

第2步：下载并安装 Docker 官方 GPG 密钥
bash
curl -fsSL https://download.docker.com/linux/ubuntu/gpg | sudo gpg --dearmor -o /etc/apt/keyrings/docker.asc
下载密钥并转换格式，用来验证安装包未被篡改。

第3步：添加 Docker 官方软件源
bash
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(lsb_release -cs) stable" | sudo tee /etc/apt/sources.list.d/docker.list
告诉系统从 Docker 官方仓库下载，并用密钥做签名验证。

第4步：更新软件包列表
bash
sudo apt update
刷新本地软件目录，读取刚加的 Docker 仓库信息。

第5步：安装 Docker 全家桶
bash
sudo apt install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
安装 Docker Engine、命令行工具、容器运行时、buildx 构建插件、compose 插件。

第6步：启动 Docker
bash
sudo service docker start
启动 Docker 后台服务。

第7步：免 sudo 使用 Docker
bash
sudo usermod -aG docker $USER
把当前用户加入 docker 组，关掉终端重开生效。

第8步：验证
bash
docker info > /dev/null 2>&1 && echo "Docker OK" || echo "Docker 挂了"
快速检查 Docker 是否正常运行。
