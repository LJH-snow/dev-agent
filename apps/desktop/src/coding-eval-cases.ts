import { codingEvalTasks } from "@dev-agent/agent-core";
import type { CodingTaskCategory as CodingEvalCategory } from "@dev-agent/model";
export type { CodingEvalCategory };

export interface CodingEvalCase {
  readonly id: string;
  readonly category: CodingEvalCategory;
  readonly title: string;
  readonly titleZh: string;
  readonly description: string;
  readonly descriptionZh: string;
}

type Check = readonly [input: unknown, expected: number | string | boolean];
export interface Challenge extends CodingEvalCase {
  readonly starter: string;
  readonly original: readonly Check[];
  readonly acceptance: readonly Check[];
}

function cart(discountPercent: number, ...lines: [number, number][]) {
  return { discountPercent, items: lines.map(([price, quantity]) => ({ price, quantity })) };
}

const events = (...ids: string[]) => ids.map(id => ({ id }));

// Keep expected values hand-authored and separate from every candidate, including the starter.
const definitions: Record<typeof codingEvalTasks[number]["id"], Omit<Challenge, "id" | "category">> = {
  "merge-ranges": {
    title: "Count covered integers", titleZh: "合并区间并去重计数",
    description: "Given unsorted inclusive integer ranges [start,end] within -10000 to 10000, return the number of distinct covered integers. Each start <= end. Empty input covers zero.",
    descriptionZh: "输入无序整数闭区间，计算合并后覆盖的不同整数个数。处理重叠、包含和负数。",
    starter: "function solve(input) { return input.reduce((n,[a,b]) => n+b-a+1,0); }",
    original: [[[], 0], [[[2, 6]], 5], [[[-4, -1], [3, 4]], 6]],
    acceptance: [[[[3, 8], [1, 5]], 8], [[[1, 9], [1, 9], [2, 3]], 9], [[[-3, 1], [1, 2], [-5, -3], [8, 8]], 9]],
  },
  "cart-total": {
    title: "Fix invoice rounding", titleZh: "修正购物车折扣舍入",
    description: "Input is {items:[{price,quantity}],discountPercent}. Prices are nonnegative integer cents and quantity is a positive integer. Apply the integer discount (0 to 100) to the entire subtotal, then round once to the nearest cent, with halves rounded up. Return integer cents.",
    descriptionZh: "按购物车总额应用百分比折扣，最后按分四舍五入，避免逐项舍入造成误差。",
    starter: "function solve(input) { return input.items.reduce((sum,x) => sum+Math.round(x.price*x.quantity*(100-input.discountPercent)/100),0); }",
    original: [[cart(20), 0], [cart(0, [30, 3], [42, 1]), 132], [cart(25, [100, 2]), 150]],
    acceptance: [[cart(50, [1, 1], [1, 1]), 1], [cart(33, [2, 1], [2, 1]), 3], [cart(50, [3, 1], [5, 1], [7, 1]), 8]],
  },
  "balanced-brackets": {
    title: "Match nested brackets", titleZh: "扩展括号匹配",
    description: "Return a boolean for whether the input string has balanced, properly nested (), [] and {} pairs. Ignore all other characters. An empty string is balanced.",
    descriptionZh: "在圆括号校验基础上支持方括号、花括号和混合嵌套，忽略普通文本。",
    starter: "function solve(input) { let n=0; for(const c of input){if(c==='(') n++; if(c===')' && --n<0) return false;} return n===0; }",
    original: [["", true], ["(x+(y))", true], [")(", false]],
    acceptance: [["([)]", false], ["{x:[1, (2)]}", true], ["a[b{c}", false]],
  },
  "group-expenses": {
    title: "Aggregate expenses", titleZh: "按类别汇总支出",
    description: "Input is an array of [category,amount] pairs where category is a lowercase ASCII word and amount is a positive integer. Return the category string with the largest combined total. Break ties by lexicographically smallest category. Return the empty string if none.",
    descriptionZh: "按类别合计支出并返回总额最高的类别，总额相同时按字典序选择。",
    starter: "function solve(input) { let best='', max=0; for(const [name,n] of input) if(n>max){best=name; max=n;} return best; }",
    original: [[[], ""], [[["books", 12]], "books"], [[["food", 8], ["tax", 11]], "tax"]],
    acceptance: [[[["cab", 3], ["bus", 5], ["cab", 3]], "cab"], [[["zoo", 6], ["art", 6]], "art"],
      [[["water", 4], ["tea", 7], ["apple", 3], ["apple", 4], ["water", 3]], "apple"]],
  },
  "dedupe-events": {
    title: "Deduplicate without mutation", titleZh: "无副作用地去重事件",
    description: "Input is an array of {id} objects with nonempty comma-free string IDs. Return unique IDs in first-seen order joined with commas, or an empty string. Refactor so read-only arrays and objects work. Do not mutate input.",
    descriptionZh: "保持事件首次出现顺序并去重，重构后也能处理被冻结的只读输入。",
    starter: "function solve(input) { const ids=[]; while(input.length){const id=input.shift().id;if(!ids.includes(id))ids.push(id);} return ids.join(','); }",
    original: [[events(), ""], [events("r", "a"), "r,a"], [events("b", "a", "b"), "b,a"]],
    acceptance: [[events("l", "m", "l", "r"), "l,m,r"], [events("2", "1", "2"), "2,1"],
      [events("toString", "__proto__", "toString"), "toString,__proto__"]],
  },
  "sort-releases": {
    title: "Sort versions without mutation", titleZh: "无副作用地排序版本号",
    description: "Input is an array of release versions with exactly three dot-separated nonnegative integer components. Return the versions sorted ascending by numeric components, joined by commas. Keep duplicates. Refactor to support read-only input and avoid in-place sorting.",
    descriptionZh: "按三段数字升序排列版本号，保留重复项并支持只读数组。",
    starter: "function solve(input) { return input.sort((a,b)=>{const x=a.split('.'),y=b.split('.');return x[0]-y[0]||x[1]-y[1]||x[2]-y[2];}).join(','); }",
    original: [[[], ""], [["1.0.0"], "1.0.0"], [["2.0.0", "1.10.0", "1.2.0"], "1.2.0,1.10.0,2.0.0"]],
    acceptance: [[["1.0.11", "1.0.2"], "1.0.2,1.0.11"], [["1.0.0", "0.0.9", "1.0.0"], "0.0.9,1.0.0,1.0.0"],
      [["2.10.1", "10.0.0", "2.9.9"], "2.9.9,2.10.1,10.0.0"]],
  },
};

export const challenges: readonly Challenge[] = codingEvalTasks.map(task => ({ ...task, ...definitions[task.id] }));
