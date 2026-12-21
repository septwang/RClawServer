/**
 * 天气查询脚本
 * 用法：node fetch_weather.js -<城市名>
 * 示例：node fetch_weather.js -上海
 */

const args = process.argv.slice(2);
let city = '';

for (const arg of args) {
    if (arg.startsWith('-')) {
        city = arg.slice(1);
    }
}

if (!city) {
    console.log('❌ 请用 -城市名 指定城市，如 -上海');
    process.exit(1);
}

async function main() {
    const url = `https://wttr.in/${encodeURIComponent(city)}?format=🌤 %l 天气预报 🌡 当前温度:%t 🤔 体感温度:%f 💧 湿度:%h 🌬 风速:%w 🌧 降雨概率:%p 🌅 日出:%S 🌇 日落:%s 🌙 月相:%m&m`;
    
    try {
        const res = await fetch(url);
        if (!res.ok) {
            console.log(`❌ 获取 ${city} 天气失败`);
            return;
        }
        const text = await res.text();
        console.log(text);
    } catch {
        console.log('❌ 网络请求失败，请稍后重试');
    }
}

main();