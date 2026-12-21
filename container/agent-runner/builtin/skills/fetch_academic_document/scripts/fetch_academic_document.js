#!/usr/bin/env node

/**
 * fetch_academic_document.js - 学术文献搜索脚本
 * 
 * 用法：
 *   node fetch_academic_document.js -关键词 -条数
 * 
 * 参数：
 *   第一个 - 后面的值 → 关键词（必填）
 *   第二个 - 后面的值 → 条数（可选，默认3，最大6）
 * 
 * 示例：
 *   node fetch_academic_document.js -人工智能
 *   node fetch_academic_document.js -人工智能 -5
 */

import https from 'https';

// 解析命令行参数
// 规则：第一个 - 后面是关键词，第二个 - 后面是条数
function parseArgs() {
    const args = process.argv.slice(2);
    let keyword = '';
    let limit = 3;
    
    let dashIndex = 0;
    
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        
        if (arg.startsWith('-')) {
            dashIndex++;
            const val = arg.substring(1);
            
            if (dashIndex === 1) {
                // 第一个 - ：关键词
                keyword = val;
            } else if (dashIndex === 2) {
                // 第二个 - ：条数
                const num = parseInt(val, 10);
                if (!isNaN(num)) {
                    limit = num;
                }
            }
            // 第三个及以后的 - 忽略
        }
    }
    
    // 条数限制 1-6
    if (limit > 6) limit = 6;
    if (limit < 1) limit = 1;
    
    return { keyword, limit };
}

// 发起 HTTPS 请求
function httpsGet(url) {
    return new Promise((resolve, reject) => {
        https.get(url, (res) => {
            let data = '';
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => {
                try {
                    resolve(JSON.parse(data));
                } catch (e) {
                    reject(e);
                }
            });
        }).on('error', reject);
    });
}

// 提取纯文本摘要
function cleanAbstract(abstract) {
    if (!abstract) return '';
    let text = abstract.replace(/<jats:p>|<\/jats:p>/g, '');
    text = text.replace(/<[^>]+>/g, '');
    text = text.replace(/&lt;/g, '<')
               .replace(/&gt;/g, '>')
               .replace(/&amp;/g, '&')
               .replace(/&quot;/g, '"')
               .replace(/&#39;/g, "'");
    text = text.trim();
    if (text.length > 300) {
        text = text.substring(0, 300) + '...';
    }
    return text;
}

// 格式化作者
function formatAuthors(authors) {
    if (!authors || authors.length === 0) return '';
    const names = authors.map(a => {
        const family = a.family || '';
        const given = a.given || '';
        return given ? `${given} ${family}` : family;
    });
    return names.join(', ');
}

// 获取年份
function getYear(issued) {
    if (!issued || !issued['date-parts'] || !issued['date-parts'][0]) return '';
    return issued['date-parts'][0][0];
}

// 检查文献字段是否完整
function isComplete(item) {
    if (!item.title?.[0]) return false;
    if (!item.author || item.author.length === 0) return false;
    if (!item['container-title']?.[0]) return false;
    if (!getYear(item.issued)) return false;
    if (!item.abstract) return false;
    if (!item.DOI) return false;
    return true;
}

async function main() {
    const { keyword, limit } = parseArgs();

    if (!keyword) {
        console.log('❌ 请提供搜索关键词（第一个 - 后面的值）');
        process.exit(1);
    }

    const encodedKeyword = encodeURIComponent(keyword);
    const fetchLimit = limit * 3;
    const url = `https://api.crossref.org/works?query.bibliographic=${encodedKeyword}&rows=${fetchLimit}&select=DOI,title,author,abstract,container-title,issued`;

    try {
        const data = await httpsGet(url);
        
        if (data.status !== 'ok') {
            console.log(`❌ API 请求失败`);
            process.exit(1);
        }

        const items = data.message?.items || [];
        const validItems = items.filter(isComplete);
        const results = validItems.slice(0, limit);
        
        if (results.length === 0) {
            console.log(`🔍 未找到与“${keyword}”相关的文献`);
            process.exit(0);
        }

        // 输出文献列表
        console.log(`已找到 ${results.length} 篇文献：\n`);
        
        const papers = [];
        for (let i = 0; i < results.length; i++) {
            const item = results[i];
            const title = item.title[0];
            const authors = formatAuthors(item.author);
            const journal = item['container-title'][0];
            const year = getYear(item.issued);
            const abstract = cleanAbstract(item.abstract);
            const doi = item.DOI;
            const url = `https://doi.org/${doi}`;

            console.log(`${i + 1}. 标题：${title}`);
            console.log(`   作者：${authors}`);
            console.log(`   期刊：${journal}`);
            console.log(`   年份：${year}`);
            console.log(`   摘要：${abstract}`);
            console.log(`   链接：${url}`);
            console.log('');

            papers.push({ title, authors, journal, year, abstract, url });
        }

        // 输出 send_media 指令
        console.log(`请用 send_media 发送：`);
        console.log(`msgType: link`);
        console.log(`items:`);
        
        for (let i = 0; i < papers.length; i++) {
            const p = papers[i];
            console.log(`  - content: ${p.url}`);
            console.log(`    caption: ${p.title} - ${p.authors} - ${p.journal} - ${p.year}`);
            console.log(`    text: 用你自己的话总结摘要`);
        }

    } catch (err) {
        console.log(`❌ 搜索失败: ${err.message}`);
        process.exit(1);
    }
}

main();