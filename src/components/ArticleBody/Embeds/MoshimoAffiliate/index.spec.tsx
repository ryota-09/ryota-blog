// NOTE: vitestのjsdom環境はrunScripts: "dangerously"で、ExecutableScriptが挿入したscript要素
// (もしものローダー)は実際に実行される。外部リソースは読み込まない設定のためbundle.jsはロードされず、
// 「bundle.jsのロード完了待ち」の状態を再現できる
import { act, render } from "@testing-library/react";
// NOTE: vitestのglobals設定に依存せず型チェック(tsc --noEmit)を通すため明示importする
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MoshimoWidget } from "@/types/content";
import MoshimoAffiliate from ".";

// 観測対象ごとのIntersectionObserverを保持し、任意のタイミングで交差を発火できるモック
class MockIntersectionObserver {
  static instances: MockIntersectionObserver[] = [];
  target: Element | null = null;
  disconnected = false;
  constructor(private callback: IntersectionObserverCallback) {
    MockIntersectionObserver.instances.push(this);
  }
  observe(target: Element) {
    this.target = target;
  }
  disconnect() {
    this.disconnected = true;
  }
  unobserve() {}
  takeRecords() {
    return [];
  }
  intersect() {
    this.callback(
      [{ isIntersecting: true, target: this.target } as IntersectionObserverEntry],
      this as unknown as IntersectionObserver,
    );
  }
}

const widget = (eid: string): MoshimoWidget =>
  ({
    n: `商品${eid}`,
    b: "メーカー",
    t: eid,
    d: "https://m.media-amazon.com",
    c_p: "/images/I",
    p: ["/x.jpg"],
    u: { u: "https://www.amazon.co.jp/dp/X", t: "amazon", r_v: "" },
    v: "2.1",
    b_l: [],
    eid,
    s: "s",
  }) as MoshimoWidget;

// ウィジェットの描画先divが属するaside(=IntersectionObserverの観測対象)の交差を発火し、
// 続くsetTimeout(合成loadディスパッチの予約)まで進める。実ブラウザのIntersectionObserverの
// コールバックは別タスクで呼ばれるため、async actでマイクロタスク(バッチ境界のリセット)も流す
const intersect = async (eid: string) => {
  const aside = document.getElementById(`msmaflink-${eid}`)?.parentElement;
  const observer = MockIntersectionObserver.instances.find((o) => o.target === aside && !o.disconnected);
  if (!observer) throw new Error(`observer for ${eid} not found`);
  await act(async () => {
    observer.intersect();
  });
  await act(async () => {
    vi.runAllTimers();
  });
};

// scriptはjsdom本体のwindow(vitestがglobalThis.jsdomとして公開)で実行され、テスト/コンポーネント側の
// window(vitestがjsdomのプロパティを写したグローバル)とは別のオブジェクトになる
type ScriptWindow = Window & { MoshimoAffiliateObject?: string };
const scriptWindow = () => (globalThis as unknown as { jsdom: { window: ScriptWindow } }).jsdom.window;

// bundle.jsが処理するキューに積まれているウィジェットのeid
const queuedEids = () =>
  (window.msmaflink?.q ?? []).map((args) => ((args as unknown[])[0] as MoshimoWidget).eid);

describe("MoshimoAffiliate(遅延初期化とキュー)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    MockIntersectionObserver.instances = [];
    vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);
    // 本番と同じく、ローダーが作るキューをコンポーネントからも参照できるよう中継する
    Object.defineProperty(window, "msmaflink", {
      configurable: true,
      get: () => scriptWindow().msmaflink,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.getElementById("msmaflink")?.remove();
    delete window.msmaflink;
    delete scriptWindow().msmaflink;
    delete scriptWindow().MoshimoAffiliateObject;
  });

  it("bundle.jsのロード完了前に2個目が発火しても、1個目のエントリがキューに残る", async () => {
    render(
      <>
        <MoshimoAffiliate widget={widget("first")} />
        <MoshimoAffiliate widget={widget("second")} />
      </>,
    );

    // 1個目がビューポートに接近 → ローダーがbundle.jsを挿入し、1個目をキューに積む
    await intersect("first");
    expect(document.getElementById("msmaflink")).not.toBeNull();
    expect(queuedEids()).toEqual(["first"]);

    // bundle.jsのロード完了前に、スクロールで2個目が発火する(本番で先頭だけ未描画になった経路)
    await intersect("second");

    // bundle.jsはロード完了時にキュー全件を処理するため、1個目が残っていれば両方描画される
    expect(queuedEids()).toEqual(["first", "second"]);
  });

  it("ソフトナビゲーションで去ったページのエントリだけがキューから取り除かれる", async () => {
    const previousPage = render(<MoshimoAffiliate widget={widget("previous")} />);
    await intersect("previous");
    expect(queuedEids()).toEqual(["previous"]);

    // 前のページがアンマウントされる(script要素もDOMから外れる)
    previousPage.unmount();

    render(<MoshimoAffiliate widget={widget("next")} />);
    await intersect("next");

    // DOMから外れたscript要素を基準にするエントリはbundle.jsが例外を起こすため残さない
    expect(queuedEids()).toEqual(["next"]);
  });
});
