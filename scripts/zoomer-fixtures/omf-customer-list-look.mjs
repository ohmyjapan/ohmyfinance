// Run through the hub with --run-fixture omf-customer-list-look.mjs --cwd <OMF worktree>.
// Plan omf-customer-list-look-20261203 (goal G1): on the order page the line from the customer's own list
// stands in its own shaded block with a tag, inside the 購入サイトと販売者 card.
// The card's real markup is taken from pages/intake/[id].vue and rendered with invented data.
// This test only reads files: no database, no network, no browser, no account.
// NOT covered here: how a real browser paints the block. Width and visibility at 390 and 1365 in light are
// covered by list:24 (scripts/finance-customer-list-integration.cjs) on a fresh build; dark paint only by screenshots.
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'

const page = 'pages/intake/[id].vue'
const TAG = 'お客様の表'
const req = createRequire(import.meta.url)

const attribute = (el, name) => el.props?.find(p => p.type === 6 && p.name === name)
const classes = el => (attribute(el, 'class')?.value?.content || '').split(/\s+/).filter(Boolean)
const kids = el => (el.children || []).filter(c => c.type === 1)
const text = node => node.type === 2 ? node.content : (node.children || []).map(text).join('')
function all(node, test, found = []) {
  for (const child of node.children || []) {
    if (child.type !== 1) continue
    if (test(child)) found.push(child)
    all(child, test, found)
  }
  return found
}

// Invented orders. The company name carries markup characters so the sentence is proven to be shown as text.
const website = { host: 'shop.example.invalid', status: '運営会社を調査中' }
const sellers = [{ merchant: '見本商店', status: '未調査' }]
const matched = 'お客様の表: 株式会社見本<A&B>商事 · T0000000000000（明細名: 見本商店 ・ 表の更新日 2026-12-03） · 店舗名がお客様の表の明細名と一致'
const absent = ['お客様の表にこの明細名はありません（見本書店 ・ 表の更新日 2026-12-03）', 'お客様の表: 金額と日付が一致する明細はありません']
const lists = {
  matched: { day: '2026-12-03', text: matched, shortText: 'お客様の表: 株式会社見本<A&B>商事 · T0000000000000',
    lines: [{ source: 'store', name: '見本商店', day: '2026-12-03', company: '株式会社見本<A&B>商事', number: 'T0000000000000', status: 'T', text: matched }] },
  absent: { day: '2026-12-03', text: absent.join(' ／ '), shortText: '',
    lines: [{ source: 'store', name: '見本書店', day: '2026-12-03', text: absent[0] }, { source: 'payment', name: '', day: '2026-12-03', text: absent[1] }] }
}

export default {
  name: 'omf-customer-list-look',
  covers: [page],
  async run() {
    const lines = []
    let failed = false
    const leg = (id, problems) => {
      if (problems.length) failed = true
      lines.push((problems.length ? 'FAIL ' : 'PASS ') + id + (problems.length ? ': ' + problems.join('; ') : ''))
    }
    try {
      const { parse } = req('@vue/compiler-sfc'), dom = req('@vue/compiler-dom')
      const { createSSRApp } = req('vue'), { renderToString } = req('@vue/server-renderer')
      const sfc = parse(await readFile(new URL('../../' + page, import.meta.url), 'utf8'), { filename: page })
      if (sfc.errors.length) throw Error('look:setup the page does not parse: ' + sfc.errors[0].message)
      const cards = all(sfc.descriptor.template.ast, el => !!attribute(el, 'data-order-parties'))
      if (cards.length !== 1) throw Error('look:setup expected one [data-order-parties] section in the page, found ' + cards.length)
      const template = cards[0].loc.source

      const draw = async parties => {
        const warnings = []
        const app = createSSRApp({ template, setup: () => ({ parties }) })
        app.config.warnHandler = message => warnings.push(String(message))
        const html = await renderToString(app)
        const root = dom.parse(html, { whitespace: 'preserve', comments: false })
        return { root, warnings, card: all(root, el => !!attribute(el, 'data-order-parties')) }
      }
      const headings = view => all(view.root, el => el.tag === 'h3').map(text)
      const tags = view => all(view.root, el => !kids(el).length && text(el) === TAG)
      const blocks = view => all(view.root, el => !!attribute(el, 'data-customer-list'))
      const common = view => [
        ...(view.warnings.length ? ['render warning: ' + view.warnings[0].slice(0, 160)] : []),
        ...(view.card.length === 1 ? [] : ['expected one card, drew ' + view.card.length])]
      // L5 rides on L1 to L3: no heading may be added to the card.
      const headingProblems = view => JSON.stringify(headings(view)) === JSON.stringify(['購入サイト', '販売者']) ? [] :
        ['look:L5 card headings are ' + JSON.stringify(headings(view))]

      const block = async (id, customerList) => {
        const view = await draw({ website, sellers, customerList }), problems = common(view)
        const found = blocks(view)
        if (found.length !== 1) problems.push('look:' + id + ' list block missing: ' + found.length + ' [data-customer-list] in the card')
        else {
          const tag = all(found[0], el => !kids(el).length && text(el) === TAG)
          if (tag.length !== 1 || ['p', 'h1', 'h2', 'h3', 'h4'].includes(tag[0]?.tag)) problems.push('look:' + id + ' expected one ' + TAG + ' tag in the block, found ' + tag.length)
          const paragraphs = all(found[0], el => el.tag === 'p')
          const exact = paragraphs.filter(p => text(p) === customerList.text)
          if (paragraphs.length !== 1 || exact.length !== 1) problems.push('look:' + id + ' expected one paragraph equal to the list sentence, found ' + exact.length + ' of ' + paragraphs.length)
          else {
            const tokens = classes(exact[0])
            if (!tokens.includes('dark:text-gray-100') || tokens.includes('text-gray-700')) problems.push('look:' + id + ' sentence colour is ' + tokens.join(' '))
            const box = all(found[0], el => kids(el).includes(exact[0]))[0] || found[0]
            if (!classes(box).includes('dark:bg-gray-800') || !kids(box).includes(tag[0])) problems.push('look:' + id + ' the box holding the tag and the sentence has no dark shade: ' + classes(box).join(' '))
          }
        }
        // list:24 looks for a paragraph with this exact text anywhere in the card: there must be exactly one.
        const everywhere = all(view.root, el => el.tag === 'p' && text(el) === customerList.text).length
        if (everywhere !== 1) problems.push('look:' + id + ' the card holds ' + everywhere + ' paragraphs equal to the list sentence')
        return { problems, headings: headingProblems(view) }
      }

      const one = await block('L1', lists.matched)
      leg('L1 matched line in its own block', one.problems)
      const two = await block('L2', lists.absent)
      leg('L2 two lines without a company in its own block', two.problems)

      const bare = await draw({ website, sellers }), bareProblems = common(bare)
      if (blocks(bare).length) bareProblems.push('look:L3 a list block is drawn without a list')
      if (tags(bare).length) bareProblems.push('look:L3 the ' + TAG + ' tag is drawn without a list')
      leg('L3 no list, no block', bareProblems)

      const absentCard = []
      for (const [name, parties] of [['no answer', null], ['no website', { sellers, customerList: lists.matched }]]) {
        const view = await draw(parties)
        if (view.warnings.length) absentCard.push('render warning (' + name + '): ' + view.warnings[0].slice(0, 160))
        if (view.card.length || blocks(view).length || tags(view).length) absentCard.push('look:L4 something is drawn with ' + name)
      }
      leg('L4 no website, no card', absentCard)

      leg('L5 headings stay 購入サイト and 販売者', [...one.headings, ...two.headings, ...headingProblems(bare)])
    } catch (error) {
      failed = true
      lines.push('FAIL ' + String(error?.message || error).slice(0, 400))
    }
    lines.push('limits: invented data rendered from the page file; no database, browser paint, model or production data.')
    return { pass: !failed, message: lines.join('\n') }
  }
}
