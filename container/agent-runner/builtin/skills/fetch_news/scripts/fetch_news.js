/**
 * 百度热搜获取脚本
 * 
 * 用法：
 *   node fetch_news.js -热搜榜        # 默认3条，热搜榜
 *   node fetch_news.js -财经榜 -6     # 6条财经榜
 *   node fetch_news.js -体育榜 -3     # 3条体育榜
 * 
 * 条数范围：1-6，默认3
 */

const args = process.argv.slice(2);
let count = 3;  // 默认3条
let tab = 'realtime';

// 参数映射：中文板块名 → 英文参数
const TAB_NAME_MAP = {
    // 中文
    '热搜榜': 'realtime',
    '首页': 'homepage',
    '民生榜': 'livelihood',
    '财经榜': 'finance',
    '体育榜': 'sports',
    '文娱榜': 'new_entertainment',
    '国际榜': 'internation_news',
    '挑战榜': 'challenge',
    '电影榜': 'movie',
    '电视剧榜': 'teleplay',
    '小说榜': 'novel',
    '短剧榜': 'drama',
    // 英文（小写）
    'realtime': 'realtime',
    'homepage': 'homepage',
    'livelihood': 'livelihood',
    'finance': 'finance',
    'sports': 'sports',
    'new_entertainment': 'new_entertainment',
    'internation_news': 'internation_news',
    'challenge': 'challenge',
    'movie': 'movie',
    'teleplay': 'teleplay',
    'novel': 'novel',
    'drama': 'drama'
};

for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('-')) {
        const val = arg.substring(1);
        // 判断是否为数字（条数）
        if (/^\d+$/.test(val)) {
            count = parseInt(val, 10);
        } 
        // 判断是否为板块名（中文）
        else if (TAB_NAME_MAP[val]) {
            tab = TAB_NAME_MAP[val];
        }
        // 判断是否为英文参数名
        else if (val === 'tab') {
            if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
                tab = args[i + 1];
                i++;
            }
        } else if (val === 'count' || val === 'limit') {
            if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
                count = parseInt(args[i + 1], 10);
                i++;
            }
        }
    }
}

// 限制条数最多6，最少1
if (count > 6) count = 6;
if (count < 1) count = 1;

const TAB_MAP = {
    homepage: '首页',
    realtime: '热搜榜',
    livelihood: '民生榜',
    finance: '财经榜',
    sports: '体育榜',
    new_entertainment: '文娱榜',
    internation_news: '国际榜',
    challenge: '挑战榜',
    movie: '电影榜',
    teleplay: '电视剧榜',
    novel: '小说榜',
    drama: '短剧榜',
};

async function main() {
    const url = `https://top.baidu.com/api/board?platform=wise&tab=${tab}`;
    
    try {
        const res = await fetch(url);
        const data = await res.json();
        const articles = data?.data?.cards?.[0]?.content?.[0]?.content;

        if (!articles || articles.length === 0) {
            console.log('📰 暂时没有获取到热搜，请稍后重试～');
            return;
        }

        const tabName = TAB_MAP[tab] || tab;
        const sliceCount = Math.min(count, articles.length);

        console.log(`已找到 ${sliceCount} 条${tabName}新闻：\n`);

        articles.slice(0, sliceCount).forEach((item, index) => {
            console.log(`${index + 1}. 标题：${item.word}`);
            console.log(`   链接：${item.url}`);
            console.log('');
        });

        console.log(`请用 send_media 发送：`);
        console.log(`msgType: link`);
        console.log(`items:`);
        
        articles.slice(0, sliceCount).forEach((item, index) => {
            console.log(`  - content: ${item.url}`);
            console.log(`    caption: ${item.word}`);
            console.log(`    text: ${tabName} 第${index + 1}条`);
        });

    } catch (error) {
        console.log('📰 热搜接口暂时不可用，请稍后重试～');
    }
}

main();