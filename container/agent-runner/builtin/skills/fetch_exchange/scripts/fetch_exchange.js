/**
 * 汇率查询脚本
 * 用法：node fetch_exchange.js -<基准货币> -<目标货币> [-金额]
 * 示例：
 *   node fetch_exchange.js -USD -CNY         查美元对人民币汇率
 *   node fetch_exchange.js -JPY -CNY -1000   1000日元等于多少人民币
 */

const args = process.argv.slice(2);
let base = '';
let target = '';
let amount = 0;

for (const arg of args) {
    if (arg.startsWith('-') && isNaN(parseFloat(arg.slice(1)))) {
        if (!base) base = arg.slice(1).toUpperCase();
        else target = arg.slice(1).toUpperCase();
    } else if (arg.startsWith('-')) {
        amount = parseFloat(arg.slice(1));
    }
}

if (!base || !target) {
    console.log('❌ 用法: node fetch_exchange.js -基准货币 -目标货币 [-金额]');
    process.exit(1);
}

async function main() {
    const url = `https://open.er-api.com/v6/latest/${base}`;

    try {
        const res = await fetch(url);
        if (!res.ok) {
            console.log(`❌ 获取 ${base} 汇率失败`);
            return;
        }
        const data = await res.json();
        if (data.result !== 'success') {
            console.log(`❌ 无效的货币代码: ${base}`);
            return;
        }

        const rate = data.rates[target];
        if (rate === undefined) {
            console.log(`❌ 找不到 ${target} 的汇率，请确认货币代码是否正确`);
            return;
        }

        // 将 API 返回的 UTC 更新时间转换为容器本地时间
        const updateTime = new Date(data.time_last_update_utc);
        const localTime = updateTime.toLocaleString(undefined, {
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            weekday: 'short',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: false
        });

        if (amount > 0) {
            const result = (amount * rate).toFixed(2);
            console.log(`💱 ${amount} ${base} = ${result} ${target}`);
            console.log(`💰 汇率: 1 ${base} = ${rate} ${target}`);
        } else {
            console.log(`💱 ${base} → ${target}`);
            console.log(`💰 汇率: 1 ${base} = ${rate} ${target}`);
        }
        console.log(`🕐 更新时间: ${localTime}`);
    } catch {
        console.log('❌ 网络请求失败，请稍后重试');
    }
}

main();