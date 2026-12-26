/*
 * 页面长图导出（PNG）
 * ------------------------------------------------------------
 * 纯前端、零依赖。直接使用浏览器自己的排版引擎重新栅格化页面快照，
 * 因此不需要截图插件，也不依赖第三方截图库。
 *
 * 对页面作者暴露：
 *   window.PageExporter.buildPlan(options)   计算导出计划（不渲染）
 *   window.PageExporter.exportPage(options, hooks) 执行导出，返回 PNG Blob
 *
 * 可选地，页面可以给需要单独导出的块加上 data-export-section 属性；
 * 未指定时使用 .card-section（本项目的两个页面均使用该 class）。
 */
(function (global) {
    'use strict';

    const UI_ATTR = 'data-page-export-ui';
    const SECTION_SELECTOR = '[data-export-section], .card-section';
    // 跨域图片（服务器未返回 Access-Control-Allow-Origin）的像素无法被画布读取。
    // 默认在直接读取失败后，经 wsrv.nl（开源图片缓存/中继，返回 Access-Control-Allow-Origin: *）
    // 取回原尺寸 PNG 再嵌入；它只对失败的那些图片生效，且结果会与网页上的显示比对，
    // 不一致或中继不可用时退回破图占位并给出警告。
    // 如不希望任何图片地址经过第三方，可在加载本脚本前设置：
    //   window.PAGE_EXPORTER_CONFIG = { imageProxy: false };                       // 禁用中继
    //   window.PAGE_EXPORTER_CONFIG = { imageProxy: 'https://your-proxy/?url={url}' };  // 换成自建中继
    // {url} 会被替换为 encodeURIComponent(原始图片地址)。页面也可以给单张 <img> 加
    // data-export-src="可跨域读取的替代地址" 来单独指定导出时使用的图片。
    // 按比例分页时，条目是不可拆分的最小单元：每张图都从条目边界开始、到条目边界结束，
    // 保证每条完整显示，下一页顶部保留条目之间原有的间距。默认识别
    // [data-export-item]、.card-component、.v-card；其他页面可以给条目加 data-export-item，
    // 或在这里设置 itemSelector: '.my-entry'。不希望出现在导出图片里的装饰可加 data-export-ignore。
    const DEFAULT_CONFIG = { imageProxy: 'https://wsrv.nl/?url={url}&output=png', itemSelector: '' };
    const DEFAULT_ITEM_SELECTOR = '[data-export-item], .card-component, .v-card';
    const HEADING_SELECTOR = '[data-export-heading], h1, h2, h3, h4, h5, h6';

    function getConfig() {
        const userConfig = global.PAGE_EXPORTER_CONFIG || {};
        return Object.assign({}, DEFAULT_CONFIG, userConfig);
    }
    // 无效的 data URL：与网页上加载失败的 <img> 一样，显示浏览器自带的占位/alt。
    const BROKEN_IMAGE_SRC = 'data:image/png;base64,';
    // Chromium / Firefox 桌面端画布的常见上限。超过时给出可操作的错误提示。
    const MAX_CANVAS_SIDE = 32767;
    const MAX_CANVAS_AREA = 268435456; // 16384 × 16384
    // 按比例分页时，单张太矮会产生大量图片；限制张数，提示用户调整比例或分辨率。
    const MAX_OUTPUTS = 200;

    class ExportError extends Error {
        constructor(message) {
            super(message);
            this.name = 'ExportError';
        }
    }

    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    function clamp(value, min, max) {
        return Math.min(max, Math.max(min, value));
    }

    function padNumber(value, total) {
        const width = Math.max(2, String(total).length);
        return String(value).padStart(width, '0');
    }

    function sanitizeFilenamePart(value, maxLength = 48) {
        const cleaned = String(value == null ? '' : value)
            .replace(/[\u0000-\u001f\u007f]/g, ' ')
            // eslint-disable-next-line no-useless-escape
            .replace(/[\\/:*?"<>|]/g, '_')
            .replace(/\s+/g, ' ')
            .trim()
            .replace(/[. ]+$/g, '');
        const sliced = Array.from(cleaned).slice(0, maxLength).join('').trim();
        return sliced || 'page';
    }

    function getPageTitle() {
        const title = (document.title || '').trim();
        return sanitizeFilenamePart(title || 'page');
    }

    function getSections() {
        return Array.from(document.querySelectorAll(SECTION_SELECTOR))
            .filter((el) => !el.closest(`[${UI_ATTR}]`))
            .map((el, index) => {
                const rect = el.getBoundingClientRect();
                const heading = el.querySelector('h2, h3, [data-export-title]');
                const title = heading && heading.textContent ? heading.textContent.trim() : '';
                const style = getComputedStyle(el);
                // 区块可见的底部边缘：裁掉被 overflow 隐藏的部分。
                let visibleBottom = rect.bottom;
                if (style.overflowY !== 'visible') {
                    visibleBottom = Math.min(visibleBottom, rect.top + el.clientTop + el.clientHeight);
                }
                return {
                    index,
                    element: el,
                    title: title || `第 ${index + 1} 节`,
                    top: rect.top + (global.scrollY || 0),
                    height: rect.height,
                    bottom: rect.top + (global.scrollY || 0) + rect.height,
                    visibleBottom: visibleBottom + (global.scrollY || 0)
                };
            })
            .filter((section) => section.height > 0.01);
    }

    function isRenderedElement(el) {
        if (!el || el.nodeType !== 1) return false;
        const rect = el.getBoundingClientRect();
        return rect.height > 0.01 && rect.width > 0.01;
    }

    /**
     * 找出分页时不可拆开的排版块（文档坐标，CSS px）：
     *   - 条目（itemSelector 命中的元素）必须完整出现在同一张图里；
     *   - 同一行/同一横排里纵向重叠的条目合成一个“行带”，不会把一行拆到两张图；
     *   - 章节标题与紧随其后的第一条/第一行绑定，避免标题单独留在页尾。
     * 每个块记录 top/bottom，buildPlan 只在块的底部选择换页边界。
     */
    function getLayoutBlocks(sections) {
        const scrollY = global.scrollY || 0;
        const config = getConfig();
        const configured = typeof config.itemSelector === 'string' ? config.itemSelector.trim() : '';
        let itemSelector = configured || DEFAULT_ITEM_SELECTOR;
        let itemEls;
        try {
            itemEls = Array.from(document.querySelectorAll(itemSelector));
        } catch (error) {
            itemSelector = DEFAULT_ITEM_SELECTOR;
            itemEls = Array.from(document.querySelectorAll(itemSelector));
        }
        const records = sections.map((section) => ({ section, bands: [], headings: [] }));
        const recordOf = (el) => {
            for (const record of records) {
                if (record.section.element && record.section.element.contains(el)) return record;
            }
            return null;
        };
        const isContent = (el) => el && el.nodeType === 1 && !el.closest(`[${UI_ATTR}], [data-export-ignore]`) && isRenderedElement(el);

        // 1) 收集每个节里的条目，并按纵向重叠合并成行带。
        itemEls.forEach((item) => {
            if (!isContent(item)) return;
            const record = recordOf(item);
            if (!record) return;
            const rect = item.getBoundingClientRect();
            const top = rect.top + scrollY;
            const bottom = Math.min(rect.bottom + scrollY, record.section.visibleBottom);
            if (bottom - top > 0.01) record.bands.push({ top, bottom });
        });

        // 整个页面都没有可识别条目时不做条目对齐，由 buildPlan 退回按高度等距切片。
        if (!records.some((record) => record.bands.length > 0)) return [];

        // 2) 只为含条目的节收集标题（条目内部的标题随条目一起移动）。
        //    没有条目的节视为普通内容，不单独设块，避免把它的标题当成可分页单元。
        records.forEach((record) => {
            if (record.bands.length === 0) return;
            const sectionEl = record.section.element;
            if (!sectionEl) return;
            let headings;
            try {
                headings = Array.from(sectionEl.querySelectorAll(HEADING_SELECTOR));
            } catch (error) {
                headings = [];
            }
            headings.forEach((heading) => {
                if (!isContent(heading)) return;
                if (heading.closest(itemSelector)) return; // 条目内部的标题随条目一起移动
                const rect = heading.getBoundingClientRect();
                const top = rect.top + scrollY;
                const bottom = Math.min(rect.bottom + scrollY, record.section.visibleBottom);
                if (bottom - top > 0.01) record.headings.push({ top, bottom });
            });
        });

        const units = [];
        const overlapEpsilon = 0.25;
        records.forEach((record) => {
            if (record.bands.length === 0) return;
            // 纵向重叠的条目属于同一行（CSS Grid / Flex 横排），合成一个不可拆分的行带。
            const sorted = record.bands.slice().sort((a, b) => a.top - b.top || a.bottom - b.bottom);
            const bands = [];
            sorted.forEach((band) => {
                const last = bands[bands.length - 1];
                if (last && band.top < last.bottom - overlapEpsilon) {
                    last.bottom = Math.max(last.bottom, band.bottom);
                } else {
                    bands.push({ top: band.top, bottom: band.bottom });
                }
            });

            // 标题与它下面的第一个行带绑定；连续多个标题也一起绑定。
            const events = bands.map((band) => ({ kind: 'band', top: band.top, bottom: band.bottom }))
                .concat(record.headings.map((heading) => ({ kind: 'heading', top: heading.top, bottom: heading.bottom })))
                .sort((a, b) => a.top - b.top || (a.kind === 'heading' ? -1 : 1));
            let pending = null;
            events.forEach((event) => {
                if (event.kind === 'heading') {
                    if (!pending) pending = { top: event.top, bottom: event.bottom };
                    else pending.bottom = Math.max(pending.bottom, event.bottom);
                } else if (pending) {
                    units.push({
                        top: Math.min(pending.top, event.top),
                        bottom: Math.max(pending.bottom, event.bottom),
                        sectionIndex: record.section.index
                    });
                    pending = null;
                } else {
                    units.push({ top: event.top, bottom: event.bottom, sectionIndex: record.section.index });
                }
            });
            // 末尾没有跟随条目的标题不设块：它会随所在页的尾部内容一起绘制。
        });
        return units;
    }

    function getMetrics() {
        const docEl = document.documentElement;
        const body = document.body;
        const cssWidth = docEl.clientWidth;
        const cssHeight = Math.max(
            docEl.scrollHeight,
            body ? body.scrollHeight : 0,
            docEl.offsetHeight,
            body ? body.offsetHeight : 0
        );
        return { cssWidth, cssHeight };
    }

    function getBackgroundColor() {
        function parse(color) {
            if (!color) return null;
            let m = color.match(/^rgba?\(([^)]+)\)$/i);
            if (m) {
                const parts = m[1].split(/[\s,\/]+/).filter(Boolean).map(parseFloat);
                if (parts.length >= 3) {
                    return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
                }
            }
            m = color.match(/^color\(srgb\s+([^)]+)\)$/i);
            if (m) {
                const parts = m[1].split(/[\s\/]+/).filter(Boolean).map(parseFloat);
                if (parts.length >= 3) {
                    return { r: parts[0] * 255, g: parts[1] * 255, b: parts[2] * 255, a: parts.length > 3 ? parts[3] : 1 };
                }
            }
            return null;
        }
        function blendOverWhite(c) {
            const a = clamp(Number.isFinite(c.a) ? c.a : 1, 0, 1);
            return `rgb(${Math.round(c.r * a + 255 * (1 - a))}, ${Math.round(c.g * a + 255 * (1 - a))}, ${Math.round(c.b * a + 255 * (1 - a))})`;
        }
        const html = parse(getComputedStyle(document.documentElement).backgroundColor);
        const body = document.body ? parse(getComputedStyle(document.body).backgroundColor) : null;
        // 与 CSS 背景传播规则近似：根元素有背景时铺满画布，否则用 body 的背景；都没有则为白色。
        let result = { r: 255, g: 255, b: 255, a: 1 };
        if (html && html.a > 0) {
            result = html;
            if (result.a < 1 && body && body.a > 0) {
                result = { r: body.r * body.a + result.r * (1 - body.a), g: body.g * body.a + result.g * (1 - body.a), b: body.b * body.a + result.b * (1 - body.a), a: 1 };
            }
        } else if (body && body.a > 0) {
            result = body;
        }
        return blendOverWhite(result);
    }

    function validatePositiveNumber(value, label) {
        const number = typeof value === 'number' ? value : Number(String(value == null ? '' : value).trim());
        if (!Number.isFinite(number) || number <= 0) {
            throw new ExportError(`${label}必须是大于 0 的数字。`);
        }
        return number;
    }

    /**
     * 计算导出计划。只读取页面布局，不会改动 DOM，也不会生成图片。
     * @param {{mode?: 'single'|'sections'|'pages', width?: number|string, ratioWidth?: number|string, ratioHeight?: number|string, sectionBreak?: boolean}} rawOptions
     * @param {{metrics?: {cssWidth:number, cssHeight:number}, sections?: Array}} [environment] 测试时可注入
     */
    function buildPlan(rawOptions, environment) {
        const options = rawOptions || {};
        const mode = options.mode || 'single';
        if (!['single', 'sections', 'pages'].includes(mode)) {
            throw new ExportError('未知的导出方式。');
        }
        const metrics = (environment && environment.metrics) || getMetrics();
        if (!(metrics.cssWidth > 0) || !(metrics.cssHeight > 0)) {
            throw new ExportError('页面尚未完成排版，无法计算导出尺寸。');
        }

        const widthNumber = Number(typeof options.width === 'string' ? options.width.trim() : options.width);
        if (!Number.isInteger(widthNumber) || widthNumber < 1) {
            throw new ExportError('横向分辨率必须是大于 0 的整数（单位：像素）。');
        }
        if (widthNumber > MAX_CANVAS_SIDE) {
            throw new ExportError(`横向分辨率 ${widthNumber} px 超出浏览器画布上限（${MAX_CANVAS_SIDE} px）。`);
        }
        const cssWidth = metrics.cssWidth;
        const cssHeight = metrics.cssHeight;
        const width = widthNumber;
        const scale = width / cssWidth;
        const sections = (environment && environment.sections) || getSections();
        const base = getPageTitle();
        const outputs = [];

        if (mode === 'sections' && sections.length === 0) {
            throw new ExportError('当前页面没有找到可分节导出的内容（.card-section）。');
        }

        let ratio = null;
        let pageHeight = null;
        let pageHeightCss = null;
        let blocks = [];
        if (mode === 'pages') {
            const ratioWidth = validatePositiveNumber(options.ratioWidth, '比例的宽度');
            const ratioHeight = validatePositiveNumber(options.ratioHeight, '比例的高度');
            if (ratioWidth > 1000 || ratioHeight > 1000) {
                throw new ExportError('比例的宽、高数值请控制在 1000 以内。');
            }
            pageHeight = Math.round(width * ratioHeight / ratioWidth);
            if (!Number.isFinite(pageHeight) || pageHeight < 1) {
                throw new ExportError('按当前横向分辨率与比例计算出的单张高度无效，请调整参数。');
            }
            pageHeightCss = pageHeight / scale;
            ratio = { width: ratioWidth, height: ratioHeight };
            blocks = (environment && environment.blocks) || getLayoutBlocks(sections);
            // 没有任何可识别条目的普通页面退回按固定高度切片，提前估算张数避免构造过大的数组。
            if (blocks.length === 0) {
                const roughCount = options.sectionBreak
                    ? sections.reduce((sum, section) => sum + Math.max(1, Math.ceil(section.height / pageHeightCss - 1e-6)), 0)
                    : Math.ceil(cssHeight / pageHeightCss - 1e-6);
                if (roughCount > MAX_OUTPUTS) {
                    throw new ExportError(`按当前比例会导出约 ${roughCount} 张图片，超过上限 ${MAX_OUTPUTS} 张。请选择更高的比例或降低横向分辨率。`);
                }
            }
        }

        function ensureCanvas(widthPx, heightPx, description) {
            if (heightPx > MAX_CANVAS_SIDE || widthPx > MAX_CANVAS_SIDE || widthPx * heightPx > MAX_CANVAS_AREA) {
                throw new ExportError(
                    `${description}需要 ${widthPx} × ${heightPx} px 的画布，超出当前浏览器的安全上限。` +
                    (mode === 'single'
                        ? '请降低横向分辨率，或改用“按比例分页 / 按节导出”。'
                        : '请降低横向分辨率或调整图片比例。')
                );
            }
        }

        function addOutput(data) {
            if (data.mode === 'pages') {
                // 通常画布高度就是所选比例的高度；只有单条本身高于一页时才会加高，这里统一校验上限。
                ensureCanvas(data.width, data.canvasHeight, `第 ${outputs.length + 1} 张分页图片`);
            }
            outputs.push(Object.assign({ index: outputs.length }, data));
        }

        if (mode === 'single') {
            const height = Math.max(1, Math.round(cssHeight * scale));
            ensureCanvas(width, height, '整页长图');
            addOutput({
                mode,
                top: 0,
                cssHeight,
                width,
                height,
                canvasHeight: height,
                drawHeight: height,
                title: '整页',
                part: 1,
                parts: 1
            });
        } else if (mode === 'sections') {
            sections.forEach((section) => {
                const height = Math.max(1, Math.round(section.height * scale));
                ensureCanvas(width, height, `第 ${section.index + 1} 节`);
                addOutput({
                    mode,
                    top: section.top,
                    cssHeight: section.height,
                    width,
                    height,
                    canvasHeight: height,
                    drawHeight: height,
                    sectionIndex: section.index,
                    title: section.title,
                    part: 1,
                    parts: 1
                });
            });
        } else if (mode === 'pages') {
            ensureCanvas(width, pageHeight, '单张分页图片');
            const epsilon = 1e-6;
            // 所有分页都在设备像素网格上计算边界：
            //   startPx/endPx 是整张图的绝对像素行；drawHeight = endPx - startPx。
            // 这样相邻两张的边界严格首尾相接（上一张的最后一行紧接着下一张的第一行）。
            // 把 CSS 坐标换算到最近的设备像素行（四舍五入，与浏览器绘制时的像素对齐一致）。
            // 相邻条目的边界是同一个 CSS 位置，换算后是同一个整数像素行：
            // 该行只属于其中一张图，不会出现上一张图底部露出下一条目的“半行”残影，
            // 也不会在两张图里重复绘制。
            const toDevicePx = (cssValue) => Math.round(cssValue * scale);
            const toUnitsPx = (list) => list
                .map((unit) => ({
                    topPx: toDevicePx(unit.top),
                    bottomPx: toDevicePx(unit.bottom),
                    sectionIndex: unit.sectionIndex
                }))
                .filter((unit) => unit.bottomPx > unit.topPx);

            /**
             * 在一个连续区间 [startPx, endPx] 内分页。
             * 规则：
             *   1) 每张图从当前页的起始位置画起；只有“条目底部”才能成为换页边界，
             *      因此条目（以及和条目绑定的标题）永远完整落在同一张图里；
             *   2) 当前页放得下的最后一个条目就是本页的结束位置；它后面的空白（条目间距、
             *      节间距）留在本页尾部或成为下一页顶部间隔；
             *   3) 下一页从上一页的结束位置开始，所以条目之间的间距原样保留在下一页顶部；
             *   4) 如果下一条目本身高于所选比例的一张图，则这一页自动加高到刚好容纳它，
             *      仍然保证条目完整，其余页仍保持所选比例。
             */
            function paginateRange(startPx, endPx, unitsPx) {
                const pages = [];
                if (!(endPx > startPx)) return pages;
                if (unitsPx.length === 0) {
                    // 没有任何可识别条目的区域：沿用原来的等距切片。
                    const parts = Math.max(1, Math.ceil((endPx - startPx) / pageHeight - epsilon));
                    for (let part = 0; part < parts; part += 1) {
                        const topPx = startPx + part * pageHeight;
                        const remaining = endPx - topPx;
                        const isFull = remaining >= pageHeight - epsilon;
                        const drawHeight = isFull ? pageHeight : Math.max(1, remaining);
                        pages.push({ startPx: topPx, drawHeight, canvasHeight: pageHeight, extended: false });
                    }
                    return pages;
                }
                let start = startPx;
                let guard = 0;
                while (start < endPx) {
                    guard += 1;
                    if (guard > MAX_OUTPUTS + 2) {
                        throw new ExportError(`按当前比例会导出超过 ${MAX_OUTPUTS} 张图片，超过上限。请选择更高的比例或降低横向分辨率。`);
                    }
                    const remaining = unitsPx.filter((unit) => unit.bottomPx > start + epsilon);
                    if (remaining.length === 0) {
                        // 最后一条之后还有普通内容：从当前边界起按原规则切完剩余部分。
                        const parts = Math.max(1, Math.ceil((endPx - start) / pageHeight - epsilon));
                        for (let part = 0; part < parts; part += 1) {
                            const topPx = start + part * pageHeight;
                            const rest = endPx - topPx;
                            const isFull = rest >= pageHeight - epsilon;
                            const drawHeight = isFull ? pageHeight : Math.max(1, rest);
                            pages.push({ startPx: topPx, drawHeight, canvasHeight: pageHeight, extended: false });
                        }
                        break;
                    }
                    const capacity = start + pageHeight;
                    const lastRemaining = remaining[remaining.length - 1];
                    if (lastRemaining.bottomPx <= capacity + epsilon && endPx <= capacity + epsilon) {
                        // 剩下的条目和尾部内容都能放进这一页：这是最后一页，一直画到区间末尾。
                        const drawHeight = endPx - start;
                        pages.push({
                            startPx: start,
                            drawHeight,
                            canvasHeight: Math.max(pageHeight, drawHeight),
                            extended: drawHeight > pageHeight
                        });
                        break;
                    }
                    let lastFit = null;
                    for (const unit of remaining) {
                        if (unit.bottomPx <= capacity + epsilon) lastFit = unit;
                        else break;
                    }
                    if (lastFit) {
                        const drawHeight = lastFit.bottomPx - start;
                        pages.push({
                            startPx: start,
                            drawHeight: Math.min(drawHeight, pageHeight),
                            canvasHeight: pageHeight,
                            extended: false
                        });
                        start = lastFit.bottomPx;
                    } else {
                        // 下一条目比一整页还高（或前面的间隔就占满了整页）：本页加高到完整容纳它。
                        const next = remaining[0];
                        const drawHeight = next.bottomPx - start;
                        pages.push({
                            startPx: start,
                            drawHeight,
                            canvasHeight: Math.max(pageHeight, drawHeight),
                            extended: drawHeight > pageHeight
                        });
                        start = next.bottomPx;
                    }
                }
                return pages;
            }

            const unitsPx = toUnitsPx(blocks);
            if (options.sectionBreak) {
                sections.forEach((section) => {
                    if (!(section.height > 0.01)) return;
                    const startPx = toDevicePx(section.top);
                    const endPx = toDevicePx(section.bottom);
                    if (!(endPx > startPx)) return;
                    const sectionUnits = unitsPx.filter((unit) => unit.sectionIndex === section.index);
                    const pages = paginateRange(startPx, endPx, sectionUnits);
                    pages.forEach((page, pageIndex) => {
                        const drawHeight = page.drawHeight;
                        addOutput({
                            mode,
                            top: page.startPx / scale,
                            cssHeight: drawHeight / scale,
                            width,
                            height: page.canvasHeight,
                            canvasHeight: page.canvasHeight,
                            drawHeight,
                            extended: Boolean(page.extended),
                            sectionIndex: section.index,
                            title: section.title,
                            part: pageIndex + 1,
                            parts: pages.length
                        });
                    });
                });
            } else {
                const pages = paginateRange(0, toDevicePx(cssHeight), unitsPx);
                pages.forEach((page, pageIndex) => {
                    const drawHeight = page.drawHeight;
                    addOutput({
                        mode,
                        top: page.startPx / scale,
                        cssHeight: drawHeight / scale,
                        width,
                        height: page.canvasHeight,
                        canvasHeight: page.canvasHeight,
                        drawHeight,
                        extended: Boolean(page.extended),
                        title: '整页',
                        part: pageIndex + 1,
                        parts: pages.length
                    });
                });
            }
        }

        const total = outputs.length;
        if (total > MAX_OUTPUTS) {
            throw new ExportError(`按当前设置会导出 ${total} 张图片，超过上限 ${MAX_OUTPUTS} 张。请选择更高的比例或降低横向分辨率。`);
        }
        outputs.forEach((output, index) => {
            output.index = index;
            output.total = total;
            output.sectionBreak = Boolean(options.sectionBreak);
            if (mode === 'single') {
                output.filename = `${base}_整页_${output.width}x${output.height}.png`;
                output.label = '整页长图';
            } else if (mode === 'sections') {
                output.filename = `${base}_${padNumber(index + 1, total)}_${sanitizeFilenamePart(output.title)}_${output.width}x${output.height}.png`;
                output.label = `第 ${index + 1} 节 · ${output.title}`;
            } else if (options.sectionBreak) {
                output.filename = `${base}_${padNumber(output.sectionIndex + 1, Math.max(9, sections.length))}_${sanitizeFilenamePart(output.title)}_${padNumber(output.part, output.parts)}of${padNumber(output.parts, output.parts)}_${output.width}x${output.height}.png`;
                output.label = `${output.title} · 第 ${output.part}/${output.parts} 张`;
            } else {
                output.filename = `${base}_分页_${padNumber(index + 1, total)}of${padNumber(total, total)}_${output.width}x${output.height}.png`;
                output.label = `连续分页 · 第 ${output.part}/${output.parts} 张`;
            }
        });

        return {
            mode,
            width,
            cssWidth,
            cssHeight,
            scale,
            ratio,
            pageHeight,
            pageHeightCss,
            sectionBreak: Boolean(options.sectionBreak),
            sections: sections.map((section) => ({ index: section.index, title: section.title, top: section.top, height: section.height })),
            blocks: blocks.map((block) => ({ top: block.top, bottom: block.bottom, sectionIndex: block.sectionIndex })),
            outputs,
            total,
            background: getBackgroundColor()
        };
    }

    /* ------------------------------------------------------------------ */
    /* 快照：克隆 DOM，内联样式与图片，随后交给浏览器重新排版、栅格化。       */
    /* ------------------------------------------------------------------ */

    async function waitForContentReady(timeoutMs = 12000) {
        if (document.fonts && document.fonts.ready) {
            try { await document.fonts.ready; } catch (error) { /* ignore */ }
        }
        // 页面数据是异步 fetch 后渲染的：若还没有任何节，等待内容出现。
        if (getSections().length === 0) {
            await new Promise((resolve) => {
                let done = false;
                const finish = () => {
                    if (done) return;
                    done = true;
                    observer.disconnect();
                    clearTimeout(timer);
                    resolve();
                };
                const observer = new MutationObserver(() => {
                    if (getSections().length > 0) finish();
                });
                observer.observe(document.documentElement, { childList: true, subtree: true });
                const timer = setTimeout(finish, timeoutMs);
            });
        }
        // 等所有 <img> 进入完成状态（成功或失败），避免把加载中的图片当成坏图。
        const images = getContentImages();
        const pending = images.filter((img) => !img.complete);
        if (pending.length > 0) {
            await Promise.race([
                Promise.all(pending.map((img) => new Promise((resolve) => {
                    img.addEventListener('load', resolve, { once: true });
                    img.addEventListener('error', resolve, { once: true });
                }))),
                sleep(timeoutMs)
            ]);
        }
        // 给异步样式（例如图片加载后计算出的 box-shadow）一帧时间落定。
        await new Promise((resolve) => requestAnimationFrame(() => resolve()));
    }

    function getContentImages() {
        return Array.from(document.images).filter((img) => !img.closest(`[${UI_ATTR}]`));
    }

    // 快照是一张 SVG 图片：其中的 @media 查询会按“输出像素尺寸”而不是网页窗口尺寸求值。
    // 为保证导出与当前网页一致，这里按网页此刻的匹配结果把媒体查询“定格”：
    // 当前命中的规则展开为普通规则（选择器优先级不变），未命中的丢弃。
    function serializeRuleList(rules) {
        let text = '';
        for (const rule of Array.from(rules || [])) {
            const isMedia = typeof CSSMediaRule !== 'undefined' ? rule instanceof CSSMediaRule : rule.type === 4 && rule.cssRules;
            const isSupports = typeof CSSSupportsRule !== 'undefined' && rule instanceof CSSSupportsRule;
            if (isMedia) {
                const condition = rule.conditionText || (rule.media && rule.media.mediaText) || 'all';
                let matched = false;
                try { matched = global.matchMedia(condition).matches; } catch (error) { matched = false; }
                if (matched) text += serializeRuleList(rule.cssRules);
                continue;
            }
            if (isSupports) {
                let supported = false;
                try { supported = Boolean(global.CSS && CSS.supports && CSS.supports(rule.conditionText)); } catch (error) { supported = false; }
                if (supported) text += serializeRuleList(rule.cssRules);
                continue;
            }
            text += rule.cssText + '\n';
        }
        return text;
    }

    async function collectCssText() {
        let css = '';
        const sheets = Array.from(document.styleSheets || []);
        for (const sheet of sheets) {
            let rules = null;
            try {
                rules = sheet.cssRules;
            } catch (error) {
                rules = null;
            }
            if (rules) {
                css += serializeRuleList(rules);
                continue;
            }
            // 跨域样式表无法读取 cssRules 时，尝试用 CORS 重新获取原文。
            if (sheet.href) {
                try {
                    const response = await fetch(sheet.href, { mode: 'cors', credentials: 'omit' });
                    if (response.ok) css += (await response.text()) + '\n';
                } catch (error) { /* 忽略无法读取的样式表 */ }
            }
        }
        return css;
    }

    function blobToDataUrl(blob) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result));
            reader.onerror = () => reject(reader.error || new Error('读取图片数据失败'));
            reader.readAsDataURL(blob);
        });
    }

    function blobToBase64(blob) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => {
                const result = String(reader.result);
                const comma = result.indexOf(',');
                resolve(comma >= 0 ? result.slice(comma + 1) : result);
            };
            reader.onerror = () => reject(reader.error || new Error('编码 SVG 失败'));
            reader.readAsDataURL(blob);
        });
    }

    async function createSnapshot(warnings) {
        const cssText = await collectCssText();
        const clone = document.documentElement.cloneNode(true);

        // 导出面板、按钮等界面不属于页面内容，不能出现在图片里。
        clone.querySelectorAll(`[${UI_ATTR}]`).forEach((node) => node.remove());
        clone.querySelectorAll('script, link[rel~="stylesheet"], link[rel="preload"][as="style"]').forEach((node) => node.remove());
        // 页面可给不希望出现在导出图片里的装饰标记 data-export-ignore，导出时隐藏它们。
        clone.querySelectorAll('[data-export-ignore]').forEach((node) => { node.style.setProperty('display', 'none', 'important'); });

        // 用收集到的最终样式替换原有样式表；CSSOM 序列化保留了生效的媒体查询、伪元素等规则。
        clone.querySelectorAll('style').forEach((node) => node.remove());
        const styleEl = document.createElement('style');
        styleEl.textContent = cssText;
        (clone.querySelector('head') || clone).appendChild(styleEl);

        const liveImages = getContentImages();
        const cloneImages = Array.from(clone.querySelectorAll('img'));
        const config = getConfig();
        // 同一张图片在页面上可能出现多次（重复条目）：只读取、编码一次。
        const embeddedCache = new Map();
        function proxyUrlFor(source) {
            const template = typeof config.imageProxy === 'string' ? config.imageProxy.trim() : '';
            if (!template) return '';
            if (!template.includes('{url}')) return '';
            try {
                const parsed = new URL(source, document.baseURI);
                if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
                if (parsed.origin === global.location.origin) return '';
                return template.split('{url}').join(encodeURIComponent(parsed.href));
            } catch (error) {
                return '';
            }
        }
        async function fetchAsDataUrl(url) {
            const response = await fetch(url, { mode: 'cors', credentials: 'omit', cache: 'force-cache' });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const blob = await response.blob();
            // 中继/服务必须返回真正的图片类型，避免把 HTML 错误页当作图片嵌入。
            if (blob.type && !/^(image\/|application\/octet-stream)/i.test(blob.type)) throw new Error(`返回的不是图片（${blob.type}）`);
            return blobToDataUrl(blob);
        }
        function decodeImage(dataUrl) {
            return new Promise((resolve, reject) => {
                const img = new Image();
                img.onload = () => resolve(img);
                img.onerror = () => reject(new Error('中继返回的图片无法解码'));
                img.src = dataUrl;
            });
        }
        // 确认中继拿到的图片与网页上实际显示的图片像素一致，避免中继返回不同尺寸/内容的图片。
        async function samePixelsAsLive(live, dataUrl) {
            const proxyImg = await decodeImage(dataUrl);
            if (proxyImg.naturalWidth !== live.naturalWidth || proxyImg.naturalHeight !== live.naturalHeight) return false;
            const w = live.naturalWidth;
            const h = live.naturalHeight;
            if (w < 1 || h < 1) return false;
            // 抽样式比较整张图的若干像素（均匀网格），足够发现缩放、裁切、压缩降质等问题。
            const cols = Math.min(12, w);
            const rows = Math.min(12, h);
            const sample = document.createElement('canvas');
            sample.width = cols;
            sample.height = rows;
            const sctx = sample.getContext('2d', { willReadFrequently: true });
            if (!sctx) return false;
            sctx.drawImage(proxyImg, 0, 0, cols, rows);
            let proxyPixels;
            try { proxyPixels = sctx.getImageData(0, 0, cols, rows).data; } catch (error) { return false; }
            // 网页上的原图可能是跨域图片，不能直接读回像素；先绘制到同样大小的小画布再比较。
            // 跨域图片画到画布会污染画布，getImageData 会抛 SecurityError —— 此时无法校验，只能信任中继。
            const liveSample = document.createElement('canvas');
            liveSample.width = cols;
            liveSample.height = rows;
            const lctx = liveSample.getContext('2d', { willReadFrequently: true });
            if (!lctx) return false;
            lctx.drawImage(live, 0, 0, cols, rows);
            let livePixels;
            try { livePixels = lctx.getImageData(0, 0, cols, rows).data; } catch (error) { return true; }
            // 原图可读时逐像素比较（允许极小的预乘误差）。
            for (let i = 0; i < proxyPixels.length; i += 4) {
                if (Math.abs(proxyPixels[i] - livePixels[i]) > 4 || Math.abs(proxyPixels[i + 1] - livePixels[i + 1]) > 4 ||
                    Math.abs(proxyPixels[i + 2] - livePixels[i + 2]) > 4 || Math.abs(proxyPixels[i + 3] - livePixels[i + 3]) > 4) return false;
            }
            return true;
        }
        async function embed(source, live) {
            if (/^data:/i.test(source)) return source;
            if (!embeddedCache.has(source)) {
                embeddedCache.set(source, (async () => {
                    // 只有可被 CORS 读取的图片才能嵌入 SVG 快照。同源图片不受影响。
                    try {
                        return await fetchAsDataUrl(source);
                    } catch (directError) {
                        const proxied = proxyUrlFor(source);
                        if (!proxied) throw directError;
                        const dataUrl = await fetchAsDataUrl(proxied);
                        if (!(await samePixelsAsLive(live, dataUrl))) throw new Error('中继返回的图片与网页显示不一致');
                        return dataUrl;
                    }
                })());
            }
            return embeddedCache.get(source);
        }
        const count = Math.min(liveImages.length, cloneImages.length);
        const tasks = [];
        for (let i = 0; i < count; i += 1) {
            const live = liveImages[i];
            const copy = cloneImages[i];
            copy.removeAttribute('srcset');
            copy.removeAttribute('sizes');
            copy.removeAttribute('loading');
            copy.removeAttribute('decoding');
            copy.removeAttribute('fetchpriority');
            const source = live.currentSrc || live.src || live.getAttribute('src') || '';
            if (!live.complete || live.naturalWidth === 0) {
                // 网页上本来就是坏图：用无效地址保留浏览器的破图图标与 alt 文本。
                copy.setAttribute('src', BROKEN_IMAGE_SRC);
                continue;
            }
            // 作者可以用 data-export-src 指定一张允许跨域读取的替代图，仅在导出时使用。
            const exportSource = live.getAttribute('data-export-src');
            if (exportSource && exportSource !== source) {
                tasks.push(embed(exportSource, live).then((dataUrl) => {
                    copy.setAttribute('src', dataUrl);
                }).catch((error) => {
                    copy.setAttribute('src', BROKEN_IMAGE_SRC);
                    warnings.push({ type: 'image', alt: live.getAttribute('alt') || '', src: source, reason: error && error.message ? error.message : '无法读取图片数据' });
                }));
                continue;
            }
            tasks.push(embed(source, live).then((dataUrl) => {
                copy.setAttribute('src', dataUrl);
            }).catch((error) => {
                copy.setAttribute('src', BROKEN_IMAGE_SRC);
                warnings.push({
                    type: 'image',
                    alt: live.getAttribute('alt') || '',
                    src: source,
                    reason: error && error.message ? error.message : '无法读取图片数据'
                });
            }));
        }
        // 并行读取图片；各任务只改自己对应的克隆节点，完成后顺序不影响结果。
        await Promise.all(tasks);

        const xml = new XMLSerializer().serializeToString(clone);
        return { xml, cssText };
    }

    function buildSvg(snapshot, output, cssWidth, cssHeight) {
        // SVG 以目标像素尺寸作为固有尺寸，HTML 仍按网页的 CSS 宽度排版。
        // viewBox = "min-x min-y width height"：只截取当前这一张对应的纵向区间。
        // 1) min-y 取整到设备像素（output.top 本身已按 scale 对齐到整数像素），保证切片边界落在像素网格上；
        // 2) viewBox 的高度按 1/scale 换算，使横向、纵向缩放比例都精确等于 输出宽度 / 网页排版宽度，
        //    避免输出高度取整后产生纵向压缩或拉伸。
        // 于是文字、阴影等是按目标分辨率重新栅格化，而不是放大位图。
        const devicePixelsPerCss = output.width / cssWidth;
        const viewTop = Math.round(output.top * devicePixelsPerCss) / devicePixelsPerCss;
        const viewHeight = output.drawHeight / devicePixelsPerCss;
        return (
            `<svg xmlns="http://www.w3.org/2000/svg" width="${output.width}" height="${output.drawHeight}" ` +
            `viewBox="0 ${viewTop} ${cssWidth} ${viewHeight}" preserveAspectRatio="none">` +
            `<foreignObject x="0" y="0" width="${cssWidth}" height="${cssHeight}">${snapshot.xml}</foreignObject>` +
            `</svg>`
        );
    }

    function loadSvgImage(dataUrl) {
        return new Promise((resolve, reject) => {
            const img = new Image();
            img.onload = () => resolve(img);
            img.onerror = () => reject(new ExportError('浏览器无法将页面快照栅格化，可能是分辨率过高导致内存不足。请降低横向分辨率后重试。'));
            img.src = dataUrl;
        });
    }

    function canvasToPngBlob(canvas) {
        return new Promise((resolve, reject) => {
            canvas.toBlob((blob) => {
                if (blob) resolve(blob);
                else reject(new ExportError('浏览器未能生成 PNG 图片，可能是分辨率过高导致内存不足。请降低横向分辨率后重试。'));
            }, 'image/png');
        });
    }

    async function renderOutput(snapshot, plan, output) {
        const svg = buildSvg(snapshot, output, plan.cssWidth, plan.cssHeight);
        // 注意：Chrome 会把通过 blob: URL 加载的 SVG（即使内含同源 data: 图片）标记为污染画布，
        // 导致 toBlob 失败；data: URL 才能稳定导出。这是本导出器必须使用 data: URL 的原因。
        const svgBlob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
        const dataUrl = 'data:image/svg+xml;base64,' + (await blobToBase64(svgBlob));
        const image = await loadSvgImage(dataUrl);

        const canvas = document.createElement('canvas');
        canvas.width = output.width;
        canvas.height = output.canvasHeight;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new ExportError('当前浏览器无法创建画布，无法导出。');
        ctx.fillStyle = plan.background;
        ctx.fillRect(0, 0, output.width, output.canvasHeight);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(image, 0, 0, output.width, output.drawHeight);
        const blob = await canvasToPngBlob(canvas);
        // 主动释放大画布占用的内存。
        canvas.width = 0;
        canvas.height = 0;
        return blob;
    }

    /**
     * 执行导出。返回的 Blob 均为 image/png，尺寸与 plan.outputs 中一致。
     * @param {object} rawOptions {mode, width, ratioWidth, ratioHeight, sectionBreak}
     * @param {{onProgress?: function, shouldCancel?: function}} [hooks]
     */
    async function exportPage(rawOptions, hooks) {
        const callbacks = hooks || {};
        const warnings = [];
        const notify = (event) => {
            if (typeof callbacks.onProgress === 'function') {
                try { callbacks.onProgress(event); } catch (error) { /* UI 回调异常不应打断导出 */ }
            }
        };
        notify({ phase: 'preparing', completed: 0, total: 0, message: '正在准备页面快照…' });
        await waitForContentReady();
        const plan = buildPlan(rawOptions);
        notify({ phase: 'snapshot', completed: 0, total: plan.total, message: '正在收集样式与图片…' });
        // 让界面先画出“准备中”的状态，再进行较重的序列化。
        await new Promise((resolve) => requestAnimationFrame(() => resolve()));
        const snapshot = await createSnapshot(warnings);
        const images = [];
        for (const output of plan.outputs) {
            if (typeof callbacks.shouldCancel === 'function' && callbacks.shouldCancel()) {
                throw new ExportError('已取消导出。');
            }
            // 每张渲染完都让出一次任务队列：既刷新进度，也让取消按钮能及时响应。
            await sleep(0);
            notify({
                phase: 'rendering',
                completed: images.length,
                total: plan.total,
                current: output,
                message: `正在生成第 ${images.length + 1} / ${plan.total} 张…`
            });
            const blob = await renderOutput(snapshot, plan, output);
            images.push({
                blob,
                filename: output.filename,
                width: output.width,
                height: output.height,
                label: output.label,
                index: output.index
            });
            notify({
                phase: 'rendering',
                completed: images.length,
                total: plan.total,
                current: output,
                message: `已生成 ${images.length} / ${plan.total} 张`
            });
        }
        notify({ phase: 'done', completed: images.length, total: plan.total, message: `已导出 ${images.length} 张 PNG` });
        return { plan, images, warnings, width: plan.width, total: plan.total };
    }

    const api = {
        version: '1.0.0',
        ExportError,
        buildPlan,
        exportPage,
        getMetrics,
        getSections,
        getBackgroundColor,
        sanitizeFilenamePart,
        _internals: { getPageTitle, collectCssText, createSnapshot, waitForContentReady }
    };
    global.PageExporter = api;

    /* ------------------------------------------------------------------ */
    /* 界面                                                                */
    /* ------------------------------------------------------------------ */

    if (typeof document === 'undefined') return;

    const RATIO_PRESETS = [
        { key: '3:4', width: 3, height: 4, label: '3 : 4', note: '竖版' },
        { key: '9:16', width: 9, height: 16, label: '9 : 16', note: '手机竖屏' },
        { key: '2:3', width: 2, height: 3, label: '2 : 3', note: '竖版' },
        { key: '4:5', width: 4, height: 5, label: '4 : 5', note: '竖版' },
        { key: '1:1', width: 1, height: 1, label: '1 : 1', note: '方形' },
        { key: '4:3', width: 4, height: 3, label: '4 : 3', note: '横版' },
        { key: '3:2', width: 3, height: 2, label: '3 : 2', note: '横版' },
        { key: '16:9', width: 16, height: 9, label: '16 : 9', note: '宽屏' },
        { key: 'custom', label: '自定义比例' }
    ];
    const WIDTH_PRESETS = [1080, 1440, 1920, 2160, 3840];
    const ICON_EXPORT = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false"><path fill="currentColor" d="M11 3h2v9.17l3.09-3.08 1.41 1.41L12 16l-5.5-5.5 1.41-1.41L11 12.17V3zM4 15h2v4h12v-4h2v6H4v-6z"/></svg>';
    const ICON_CLOSE = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false"><path fill="currentColor" d="M6.4 5 5 6.4 10.6 12 5 17.6 6.4 19 12 13.4 17.6 19 19 17.6 13.4 12 19 6.4 17.6 5 12 10.6 6.4 5z"/></svg>';

    const state = {
        overlay: null,
        dialog: null,
        fab: null,
        mode: 'single',
        widthTouched: false,
        busy: false,
        lastFocus: null,
        resultUrls: [],
        plan: null,
        planError: null
    };

    function el(tag, attrs, children) {
        const node = document.createElement(tag);
        if (attrs) {
            Object.keys(attrs).forEach((key) => {
                const value = attrs[key];
                if (value == null || value === false) return;
                if (key === 'class') node.className = value;
                else if (key === 'text') node.textContent = value;
                else if (key === 'html') node.innerHTML = value;
                else if (key === 'checked' || key === 'disabled' || key === 'selected') node[key] = Boolean(value);
                else node.setAttribute(key, value === true ? '' : String(value));
            });
        }
        if (children) {
            (Array.isArray(children) ? children : [children]).forEach((child) => {
                if (child == null) return;
                node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
            });
        }
        return node;
    }

    function buildUi() {
        const naturalWidth = document.documentElement.clientWidth;
        const ratioOptions = RATIO_PRESETS.map((preset) => {
            const option = el('option', { value: preset.key, text: preset.note ? `${preset.label}（${preset.note}）` : preset.label });
            if (preset.key === '3:4') option.selected = true;
            return option;
        });

        const widthInput = el('input', {
            id: 'pe-width', class: 'pe-input pe-width-input', type: 'number', inputmode: 'numeric',
            min: '1', max: String(MAX_CANVAS_SIDE), step: '1', value: String(naturalWidth),
            'aria-describedby': 'pe-width-hint'
        });
        const widthPresets = el('div', { class: 'pe-presets', role: 'group', 'aria-label': '常用横向分辨率' });
        const presetButtons = [];
        const originalButton = el('button', { type: 'button', class: 'pe-chip', 'data-width': 'original', text: `原始 ${naturalWidth}`, title: '使用当前页面排版宽度（不缩放）' });
        presetButtons.push(originalButton);
        widthPresets.appendChild(originalButton);
        WIDTH_PRESETS.forEach((value) => {
            const button = el('button', { type: 'button', class: 'pe-chip', 'data-width': String(value), text: `${value} px` });
            presetButtons.push(button);
            widthPresets.appendChild(button);
        });

        function makeModeCard(value, title, description) {
            const input = el('input', { type: 'radio', name: 'pe-mode', value, class: 'pe-radio-input' });
            if (value === 'single') input.checked = true;
            const card = el('label', { class: 'pe-mode-card' }, [
                input,
                el('span', { class: 'pe-radio-dot', 'aria-hidden': 'true' }),
                el('span', { class: 'pe-mode-text' }, [
                    el('span', { class: 'pe-mode-title', text: title }),
                    el('span', { class: 'pe-mode-desc', text: description })
                ])
            ]);
            return card;
        }
        const modeSingle = makeModeCard('single', '整页一张', '把整个页面导出为一张连续的 PNG 长图。');
        const modeSections = makeModeCard('sections', '按节分别导出', '每个章节各自生成一张 PNG，高度随该节内容。');
        const modePages = makeModeCard('pages', '按比例自动分页', '保持所选宽高比，在条目之间分页，每条完整显示。');

        const ratioSelect = el('select', { id: 'pe-ratio', class: 'pe-select' }, ratioOptions);
        const ratioWidthInput = el('input', { id: 'pe-ratio-w', class: 'pe-input pe-ratio-input', type: 'number', min: '1', max: '1000', step: 'any', value: '3', 'aria-label': '比例的宽度数值' });
        const ratioHeightInput = el('input', { id: 'pe-ratio-h', class: 'pe-input pe-ratio-input', type: 'number', min: '1', max: '1000', step: 'any', value: '4', 'aria-label': '比例的高度数值' });
        const customRatio = el('div', { class: 'pe-custom-ratio', id: 'pe-custom-ratio', hidden: true }, [
            el('span', { class: 'pe-custom-label', text: '自定义' }), ratioWidthInput,
            el('span', { class: 'pe-colon', text: ':' }), ratioHeightInput
        ]);
        const breakCheckbox = el('input', { id: 'pe-section-break', type: 'checkbox', class: 'pe-checkbox-input' });
        const breakHint = el('span', { class: 'pe-check-desc', text: '每节从新图顶部开始；前一节未铺满的图片尾部留空。高于单张的节会继续分到下一张。' });
        const breakRow = el('label', { class: 'pe-check-row', for: 'pe-section-break' }, [
            breakCheckbox,
            el('span', { class: 'pe-checkbox-box', 'aria-hidden': 'true' }),
            el('span', { class: 'pe-check-text' }, [
                el('span', { class: 'pe-check-title', text: '每一节另起一张图' }),
                breakHint
            ])
        ]);
        const pagesOptions = el('div', { class: 'pe-pages-options', id: 'pe-pages-options' }, [
            el('div', { class: 'pe-field pe-ratio-field' }, [
                el('label', { class: 'pe-label', for: 'pe-ratio', text: '图片宽高比（宽 : 高）' }),
                el('div', { class: 'pe-ratio-row' }, [ratioSelect, customRatio])
            ]),
            breakRow
        ]);

        const summary = el('div', { class: 'pe-summary', id: 'pe-summary', role: 'status', 'aria-live': 'polite' });
        const widthHint = el('div', { class: 'pe-hint', id: 'pe-width-hint' });
        const status = el('div', { class: 'pe-status', id: 'pe-status', role: 'status', 'aria-live': 'polite', hidden: true });
        const progressBar = el('div', { class: 'pe-progress-bar', id: 'pe-progress-bar' });
        const progress = el('div', { class: 'pe-progress', hidden: true }, [progressBar]);
        const results = el('div', { class: 'pe-results', id: 'pe-results', hidden: true });

        const cancelButton = el('button', { type: 'button', class: 'pe-btn pe-btn-secondary', id: 'pe-cancel', text: '取消' });
        const exportButton = el('button', { type: 'submit', class: 'pe-btn pe-btn-primary', id: 'pe-export', text: '导出 PNG' });

        const form = el('form', { class: 'pe-form', id: 'pe-form', novalidate: true }, [
            el('div', { class: 'pe-dialog-body' }, [
                el('section', { class: 'pe-section' }, [
                    el('h3', { class: 'pe-legend', text: '导出方式' }),
                    el('div', { class: 'pe-mode-list', role: 'radiogroup', 'aria-label': '导出方式' }, [modeSingle, modeSections, modePages])
                ]),
                el('section', { class: 'pe-section' }, [
                    el('label', { class: 'pe-label', for: 'pe-width', text: '横向分辨率' }),
                    el('div', { class: 'pe-width-row' }, [
                        el('div', { class: 'pe-width-input-wrap' }, [widthInput, el('span', { class: 'pe-unit', text: 'px' })]),
                        widthPresets
                    ]),
                    widthHint
                ]),
                el('section', { class: 'pe-section pe-pages-section', id: 'pe-pages-section', hidden: true }, [pagesOptions]),
                summary,
                el('div', { class: 'pe-export-feedback' }, [status, progress, results])
            ]),
            el('div', { class: 'pe-dialog-footer' }, [cancelButton, exportButton])
        ]);

        const dialog = el('div', {
            class: 'pe-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'pe-title', tabindex: '-1'
        }, [
            el('div', { class: 'pe-dialog-header' }, [
                el('div', { class: 'pe-heading-group' }, [
                    el('h2', { class: 'pe-title', id: 'pe-title', text: '导出为长图' }),
                    el('p', { class: 'pe-subtitle', text: 'PNG · 保持当前页面排版，按目标像素宽度重新栅格化' })
                ]),
                el('button', { type: 'button', class: 'pe-icon-btn', id: 'pe-close', 'aria-label': '关闭导出面板', html: ICON_CLOSE })
            ]),
            form
        ]);

        const overlay = el('div', { class: 'pe-overlay', hidden: true }, [dialog]);
        const fab = el('button', { type: 'button', class: 'pe-fab', 'aria-haspopup': 'dialog', 'aria-controls': 'pe-overlay', title: '将当前页面导出为 PNG 长图' }, [
            el('span', { class: 'pe-fab-icon', html: ICON_EXPORT }),
            el('span', { text: '导出长图' })
        ]);
        overlay.id = 'pe-overlay';
        fab.setAttribute(UI_ATTR, '');
        overlay.setAttribute(UI_ATTR, '');
        document.body.appendChild(fab);
        document.body.appendChild(overlay);

        state.overlay = overlay;
        state.dialog = dialog;
        state.fab = fab;
        state.widthInput = widthInput;
        state.widthPresets = presetButtons;
        state.ratioSelect = ratioSelect;
        state.ratioWidthInput = ratioWidthInput;
        state.ratioHeightInput = ratioHeightInput;
        state.customRatio = customRatio;
        state.breakCheckbox = breakCheckbox;
        state.breakHint = breakHint;
        state.pagesOptions = pagesOptions;
        state.pagesSection = dialog.querySelector('#pe-pages-section');
        state.summary = summary;
        state.widthHint = widthHint;
        state.status = status;
        state.progress = progress;
        state.progressBar = progressBar;
        state.results = results;
        state.cancelButton = cancelButton;
        state.exportButton = exportButton;
        state.form = form;

        bindUiEvents();
        syncUi();
    }

    function getSelectedMode() {
        const checked = state.dialog.querySelector('input[name="pe-mode"]:checked');
        return checked ? checked.value : 'single';
    }

    function readUiOptions() {
        let ratioWidth;
        let ratioHeight;
        if (state.ratioSelect.value === 'custom') {
            ratioWidth = state.ratioWidthInput.value;
            ratioHeight = state.ratioHeightInput.value;
        } else {
            const preset = RATIO_PRESETS.find((item) => item.key === state.ratioSelect.value) || RATIO_PRESETS[0];
            ratioWidth = preset.width;
            ratioHeight = preset.height;
        }
        return {
            mode: getSelectedMode(),
            width: state.widthInput.value,
            ratioWidth,
            ratioHeight,
            sectionBreak: state.breakCheckbox.checked
        };
    }

    function syncUi() {
        if (!state.dialog) return;
        const options = readUiOptions();
        const mode = options.mode;
        state.mode = mode;
        state.pagesSection.hidden = mode !== 'pages';
        state.customRatio.hidden = state.ratioSelect.value !== 'custom';
        // 兼容不支持 :has() 的旧浏览器：同步选中样式类。
        state.dialog.querySelectorAll('.pe-mode-card').forEach((card) => {
            const input = card.querySelector('input[name="pe-mode"]');
            card.classList.toggle('is-checked', Boolean(input && input.checked));
        });

        const naturalWidth = document.documentElement.clientWidth;
        state.widthPresets.forEach((button) => {
            const isOriginal = button.getAttribute('data-width') === 'original';
            const value = isOriginal ? naturalWidth : Number(button.getAttribute('data-width'));
            // “原始”按钮始终显示当前排版宽度（滚动条出现前后 clientWidth 会变化）。
            if (isOriginal) button.textContent = `原始 ${naturalWidth}`;
            button.classList.toggle('is-active', String(value) === String(state.widthInput.value).trim());
        });

        let plan = null;
        let error = null;
        try {
            plan = buildPlan(options);
        } catch (caught) {
            error = caught;
        }
        state.plan = plan;
        state.planError = error;

        state.summary.classList.toggle('is-error', Boolean(error));
        state.summary.innerHTML = '';
        // 条目比所选比例的单张还高时，分页会为它自动加高画布；提前在界面上提醒（不必等到导出完成）。
        const extendedOutputs = !error && plan.mode === 'pages'
            ? plan.outputs.filter((output) => output.height > plan.pageHeight + 0.5)
            : [];
        state.breakHint.textContent = extendedOutputs.length > 0
            ? `每节从新图顶部开始；前一节未铺满的图片尾部留空。高于单张的节会继续分到下一张；单个条目本身高于所选比例时，该张会自动加高以完整容纳它。`
            : '每节从新图顶部开始；前一节未铺满的图片尾部留空。高于单张的节会继续分到下一张。';
        if (error) {
            state.summary.appendChild(el('span', { class: 'pe-summary-icon', text: '!' }));
            state.summary.appendChild(el('span', { text: error.message }));
            state.widthHint.textContent = `当前页面排版宽度 ${naturalWidth} px`;
        } else {
            const scaleText = `×${plan.scale.toFixed(plan.scale >= 10 ? 1 : 2).replace(/\.?0+$/, '')}`;
            let headline = '';
            if (plan.mode === 'single') {
                headline = `将导出 1 张 PNG · ${plan.width} × ${plan.outputs[0].height} px`;
            } else if (plan.mode === 'sections') {
                headline = `将导出 ${plan.total} 张 PNG · 每张宽 ${plan.width} px，高度随各节内容`;
            } else {
                headline = extendedOutputs.length === 0
                    ? `将导出 ${plan.total} 张 PNG · 每张 ${plan.width} × ${plan.pageHeight} px`
                    : `将导出 ${plan.total} 张 PNG · 每张宽 ${plan.width} px，常规页高 ${plan.pageHeight} px`;
            }
            state.summary.appendChild(el('span', { class: 'pe-summary-icon', text: '✓' }));
            state.summary.appendChild(el('span', { class: 'pe-summary-main', text: headline }));
            state.widthHint.textContent = `当前页面排版宽度 ${plan.cssWidth} px，输出宽度 ${plan.width} px（${scaleText}）；换行与布局保持不变。`;

            if (plan.mode === 'pages' && plan.sectionBreak) {
                const groups = [];
                plan.outputs.forEach((output) => {
                    const last = groups[groups.length - 1];
                    if (last && last.sectionIndex === output.sectionIndex) last.count += 1;
                    else groups.push({ sectionIndex: output.sectionIndex, title: output.title, count: 1 });
                });
                const detail = groups.map((group) => `${group.title} ${group.count} 张`).join(' · ');
                state.summary.appendChild(el('span', { class: 'pe-summary-detail', text: `每节另起一张：${detail}` }));
                if (plan.blocks.length > 0) {
                    state.summary.appendChild(el('span', { class: 'pe-summary-detail', text: '每节内部同样在条目之间换页，每条完整显示。' }));
                }
            } else if (plan.mode === 'sections') {
                const detail = plan.outputs.map((output, index) => `${index + 1}. ${output.title}（${output.width} × ${output.height}）`).join('　');
                state.summary.appendChild(el('span', { class: 'pe-summary-detail pe-summary-list', text: detail }));
                const short = plan.outputs.filter(outputHasBlankTail);
                if (short.length > 0) {
                    state.summary.appendChild(el('span', {
                        class: 'pe-summary-detail pe-summary-list',
                        text: `其中 ${short.length} 张在节末尾保留白色留空，使同批图片保持统一的横向分辨率：` + short.map((output) => `${output.title}（${output.width} × ${output.height}）`).join('、')
                    }));
                }
            } else if (plan.mode === 'pages') {
                const last = plan.outputs[plan.outputs.length - 1];
                const lastBlank = outputHasBlankTail(last);
                const breakNote = plan.blocks.length > 0 ? ' · 在条目之间换页，每条完整显示' : '';
                state.summary.appendChild(el('span', {
                    class: 'pe-summary-detail',
                    text: `${plan.ratio.width} : ${plan.ratio.height}${breakNote}${lastBlank && extendedOutputs.length === 0 ? ' · 最后一张尾部留空' : ''}`
                }));
                if (extendedOutputs.length > 0) {
                    const heights = Array.from(new Set(plan.outputs.map((output) => output.height))).sort((a, b) => a - b);
                    state.summary.appendChild(el('span', {
                        class: 'pe-summary-detail',
                        text: `有 ${extendedOutputs.length} 张包含高于所选比例的单个条目，已自动加高到 ${heights.map((value) => `${value} px`).join(' / ')} 以完整容纳；其余图片保持所选比例。`
                    }));
                }
                // 页面很多时只列出首尾几项，避免摘要变成一整屏文字。
                const listed = plan.total <= 8 ? plan.outputs : plan.outputs.slice(0, 3).concat(null, plan.outputs[plan.outputs.length - 1]);
                const detail = listed.map((output) => {
                    if (output === null) return '…';
                    let heightNote = '';
                    if (output.height > plan.pageHeight + 0.5) heightNote = `（加高到 ${output.height} px）`;
                    else if (output === last && outputHasBlankTail(output)) heightNote = '（尾部留空）';
                    return `第 ${output.part} 张：网页 ${describeRange(output)}${heightNote}`;
                }).join('　');
                state.summary.appendChild(el('span', { class: 'pe-summary-detail pe-summary-list', text: detail }));
            }
        }
        state.exportButton.disabled = Boolean(error) || state.busy;
        state.cancelButton.disabled = false;
        state.cancelButton.textContent = state.busy ? '取消导出' : '取消';
        state.exportButton.textContent = state.busy ? '正在导出…' : '导出 PNG';
    }

    function outputHasBlankTail(output) {
        return output.drawHeight < output.height - 0.5;
    }

    // 按比例分页时，每张图覆盖的网页纵向区间（CSS px），便于界面展示与测试核对。
    function describeRange(output) {
        const start = Math.round(output.top * 100) / 100;
        const end = Math.round((output.top + output.cssHeight) * 100) / 100;
        return `${start}–${end} px`;
    }

    function setBusy(busy) {
        state.busy = busy;
        state.dialog.classList.toggle('is-busy', busy);
        state.form.querySelectorAll('input, select, button').forEach((control) => {
            if (control === state.cancelButton) return;
            control.disabled = busy;
        });
        state.fab.disabled = busy;
        if (!busy) {
            // 恢复按钮状态时 syncUi 会根据校验结果重新禁用导出按钮。
            state.form.querySelectorAll('input, select, button').forEach((control) => { control.disabled = false; });
            state.fab.disabled = false;
            syncUi();
        } else {
            state.exportButton.disabled = true;
            state.cancelButton.disabled = false;
            state.cancelButton.textContent = '取消导出';
            state.exportButton.textContent = '正在导出…';
        }
    }

    function clearResults() {
        state.resultUrls.forEach((url) => URL.revokeObjectURL(url));
        state.resultUrls = [];
        state.results.hidden = true;
        state.results.innerHTML = '';
        state.status.hidden = true;
        state.status.className = 'pe-status';
        state.status.innerHTML = '';
        state.progress.hidden = true;
        state.progressBar.style.width = '0%';
    }

    function triggerDownload(blob, filename) {
        const url = URL.createObjectURL(blob);
        state.resultUrls.push(url);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = filename;
        anchor.rel = 'noopener';
        anchor.style.display = 'none';
        document.body.appendChild(anchor);
        anchor.click();
        setTimeout(() => anchor.remove(), 1000);
        return url;
    }

    function showStatus(kind, text) {
        state.status.hidden = false;
        state.status.className = `pe-status is-${kind}`;
        state.status.innerHTML = '';
        state.status.appendChild(el('span', { class: 'pe-status-icon', text: kind === 'success' ? '✓' : kind === 'warning' ? '!' : kind === 'error' ? '×' : '…' }));
        state.status.appendChild(el('span', { text }));
    }

    function describeWarnings(warnings) {
        const failed = warnings.filter((warning) => warning.type === 'image');
        if (failed.length === 0) return '';
        const names = failed.slice(0, 3).map((warning) => `「${warning.alt || '未命名图片'}」`).join('、');
        const more = failed.length > 3 ? ` 等 ${failed.length} 张` : '';
        return `注意：${names}${more}来自不允许跨域读取的图片源，浏览器禁止把它们写入图片，导出结果中这些位置显示为破图占位。其余内容不受影响。`;
    }

    function openDialog() {
        if (state.busy) return;
        state.lastFocus = document.activeElement;
        clearResults();
        state.overlay.hidden = false;
        // 面板打开时若用户尚未手动改过宽度，则跟随当前视口宽度。
        if (!state.widthTouched) {
            state.widthInput.value = String(document.documentElement.clientWidth);
        }
        syncUi();
        requestAnimationFrame(() => {
            state.overlay.classList.add('is-open');
            state.dialog.focus({ preventScroll: true });
        });
    }

    function closeDialog() {
        if (state.busy) return;
        state.overlay.classList.remove('is-open');
        state.overlay.hidden = true;
        clearResults();
        if (state.lastFocus && typeof state.lastFocus.focus === 'function') {
            state.lastFocus.focus({ preventScroll: true });
        }
    }

    async function handleExport() {
        if (state.busy) return;
        let options;
        try {
            options = readUiOptions();
            buildPlan(options); // 以点击时的最新状态再校验一次
        } catch (error) {
            syncUi();
            return;
        }
        clearResults();
        state.busy = true;
        state.cancelled = false;
        setBusy(true);
        state.progress.hidden = false;
        state.progressBar.style.width = '4%';
        showStatus('info', '正在准备页面快照…');
        let result = null;
        try {
            result = await exportPage(options, {
                shouldCancel: () => state.cancelled,
                onProgress: (event) => {
                    if (event.phase === 'preparing' || event.phase === 'snapshot') {
                        showStatus('info', event.message);
                        state.progressBar.style.width = event.phase === 'snapshot' ? '8%' : '3%';
                    } else if (event.phase === 'rendering') {
                        const percent = 8 + Math.round((event.completed / Math.max(1, event.total)) * 92);
                        state.progressBar.style.width = `${Math.max(8, percent)}%`;
                        showStatus('info', event.message);
                    } else if (event.phase === 'done') {
                        state.progressBar.style.width = '100%';
                    }
                }
            });
            // 逐张触发下载；同时保留结果列表，浏览器若拦截连续下载可在此手动点击。
            state.results.hidden = false;
            state.results.innerHTML = '';
            // 结果出现后让摘要区域滚动到可见位置。
            if (typeof state.results.scrollIntoView === 'function') {
                try { state.results.scrollIntoView({ block: 'nearest' }); } catch (error) { /* 忽略旧浏览器 */ }
            }
            const warningText = describeWarnings(result.warnings);
            showStatus(result.warnings.length ? 'warning' : 'success', `已导出 ${result.total} 张 PNG（${result.width} px 宽）。${warningText}`);
            result.images.forEach((image) => {
                const url = triggerDownload(image.blob, image.filename);
                const size = image.blob.size >= 1048576 ? `${(image.blob.size / 1048576).toFixed(2)} MB` : `${Math.max(1, Math.round(image.blob.size / 1024))} KB`;
                const link = el('a', { class: 'pe-result-item', href: url, download: image.filename, title: `再次下载 ${image.filename}` }, [
                    el('span', { class: 'pe-result-name', text: image.filename }),
                    el('span', { class: 'pe-result-meta', text: `${image.width} × ${image.height} · ${size}` })
                ]);
                state.results.appendChild(link);
            });
        } catch (error) {
            const cancelled = state.cancelled;
            showStatus(cancelled ? 'info' : 'error', cancelled ? '已取消导出，没有下载任何图片。' : (error && error.message ? error.message : String(error)));
            state.progressBar.style.width = cancelled ? '0%' : '100%';
            if (!cancelled) console.error('[PageExporter] 导出失败:', error);
        } finally {
            state.busy = false;
            setBusy(false);
            state.cancelButton.disabled = false;
            state.cancelButton.textContent = '关闭';
            if (result) state.progressBar.style.width = '100%';
        }
    }

    function trapFocus(event) {
        if (event.key !== 'Tab') return;
        const focusable = Array.from(state.dialog.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), a[href]'))
            .filter((node) => node.offsetParent !== null || node === document.activeElement);
        if (focusable.length === 0) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && (document.activeElement === first || document.activeElement === state.dialog)) {
            event.preventDefault();
            last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
        }
    }

    function bindUiEvents() {
        state.fab.addEventListener('click', openDialog);
        // 只有“按下”和“松开”都发生在遮罩空白区域时才关闭：
        // 在面板内按下后拖到空白处松开不算；在空白处按下后拖进面板松开也不算。
        let backdropPress = null;
        const isBackdrop = (target) => target === state.overlay;
        state.overlay.addEventListener('pointerdown', (event) => {
            if (event.button !== 0) return;
            backdropPress = isBackdrop(event.target) ? event.pointerId : null;
        });
        // pointerup 会派发到按下时捕获指针的元素，所以在遮罩上监听即可拿到松开的真实目标。
        state.overlay.addEventListener('pointerup', (event) => {
            if (event.button !== 0) return;
            const startedOnBackdrop = backdropPress === event.pointerId;
            backdropPress = null;
            if (startedOnBackdrop && isBackdrop(event.target)) closeDialog();
        });
        state.overlay.addEventListener('pointercancel', () => { backdropPress = null; });
        // 兜底：没有 Pointer Events 的环境退回 click，并确认按下也始于空白区域。
        state.overlay.addEventListener('click', (event) => {
            if (typeof global.PointerEvent === 'undefined' && isBackdrop(event.target)) closeDialog();
        });
        state.dialog.querySelector('#pe-close').addEventListener('click', closeDialog);
        state.cancelButton.addEventListener('click', () => {
            if (state.busy) {
                state.cancelled = true;
                showStatus('info', '正在取消…');
            } else {
                closeDialog();
            }
        });
        state.form.addEventListener('submit', (event) => {
            event.preventDefault();
            handleExport();
        });
        state.dialog.addEventListener('change', (event) => {
            const target = event.target;
            if (target && target.name === 'pe-mode') syncUi();
            else if (target === state.ratioSelect) {
                if (target.value !== 'custom') {
                    const preset = RATIO_PRESETS.find((item) => item.key === target.value);
                    if (preset) {
                        state.ratioWidthInput.value = String(preset.width);
                        state.ratioHeightInput.value = String(preset.height);
                    }
                }
                syncUi();
            } else if (target === state.breakCheckbox) syncUi();
            else if (target === state.widthInput) {
                state.widthTouched = true;
                syncUi();
            }
        });
        state.dialog.addEventListener('input', (event) => {
            const target = event.target;
            if (target === state.widthInput) state.widthTouched = true;
            if (target === state.widthInput || target === state.ratioWidthInput || target === state.ratioHeightInput) syncUi();
        });
        state.widthPresets.forEach((button) => {
            button.addEventListener('click', () => {
                const raw = button.getAttribute('data-width');
                state.widthInput.value = raw === 'original' ? String(document.documentElement.clientWidth) : raw;
                state.widthTouched = raw !== 'original';
                syncUi();
            });
        });
        state.overlay.addEventListener('keydown', (event) => {
            if (event.key === 'Escape') {
                event.preventDefault();
                closeDialog();
            } else {
                trapFocus(event);
            }
        });
        global.addEventListener('resize', () => {
            if (state.overlay && !state.overlay.hidden && !state.busy) {
                if (!state.widthTouched) state.widthInput.value = String(document.documentElement.clientWidth);
                syncUi();
            }
        });
    }

    function initUi() {
        if (state.overlay) return;
        buildUi();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initUi, { once: true });
    } else {
        initUi();
    }
})(typeof window !== 'undefined' ? window : globalThis);
