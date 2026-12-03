# 研究分支：離線賣點回測

此資料夾僅供研究，不得作為正式買賣訊號。正式網站的 `main` 分支、持股紀錄、同步設定與 Render 服務不受此研究流程影響。

## V21

執行器：`research/v21-offline.cjs`。僅支援 `0050`，輸入為 **已由正式資料管線驗證並調整好的快照**，而非原始 Yahoo 或 TWSE 日線。

```sh
node research/v21-offline.cjs snapshot.json v21-result.json
```

快照格式：

```json
{
  "code": "0050",
  "adjustmentBasis": "server-adjustedRows",
  "history": {
    "ready": true,
    "source": "validated snapshot",
    "validation": {
      "priceHistoryPass": true,
      "backtestPrecisionPass": true,
      "dividendCoveragePass": true
    },
    "adjustmentAnomalies": [],
    "rows": [
      {"date":"2026-11-30","aOpen":100,"aClose":100,"volume":1000000}
    ]
  },
  "market": {
    "source": "validated market snapshot",
    "rows": [
      {"date":"2026-11-30","close":30000}
    ]
  }
}
```

以上只有一列，是**結構示意**，不足以執行回測。實際需至少 300 筆 ETF 調整後日線及完整對齊的大盤資料。輸出路徑須是尚不存在的新檔案；程式使用 `wx`，避免覆蓋既有研究結果。

## 限制與驗收門檻

- 快照中的調整後價位、拆分、配息與成交量尺度必須核對來源；標註 `adjustmentBasis` 本身不代表已完成查核。
- 當資料驗證不通過或市場覆蓋率不足，回測應拒絕給出可用績效。
- V21 使用重複研究過的歷史資料，70/30 時序切分**不是獨立、未碰過的樣本外資料**；不得據此宣稱已證明實盤優勢。
- 檢查 `unresolved`、`quality`、`audit`、`missingOpenDays`，尤其是 2025 拆分、股息調整、歷史 OHLC 缺值及公司行事曆。
- 不得把研究回測結果連接到正式買入／賣出 Gate、Supabase、IndexedDB、持股或交易紀錄。
- V22 研究前先完成資料快照、離線重跑、結果一致性及未來資料洩漏檢查。

## 安全邊界

此分支**不是**部署來源；不要將研究分支設為 Render 的自動部署分支。不得合併到 `main`，除非另行完成正式交易核心的獨立回歸測試與明確驗收。
