# @hagent/tool-weather

[WeatherAPI の予報 API](https://www.weatherapi.com/docs/forecast-api/) またはホスト独自の WeatherProvider を利用します。

## npm からのインストール

Node.js 24.24 以降の 24 系または 26.15 以降の 26 系を使います。プロジェクトのルートで実行してください。

```sh
npm install @hagent/tool-weather @hagent/core
```

次のコマンドで `function` と表示されれば、ES モジュールとして読み込めています。API キーや外部サービスへの接続は不要です。

```sh
node --input-type=module -e "import { weather } from '@hagent/tool-weather'; console.log(typeof weather)"
```

## 使用例

環境変数 `WEATHERAPI_KEY` に API キーを設定します。次の例は外部サービスに接続し、契約に応じて利用枠を消費します。

```ts
import { weather, weatherApi } from "@hagent/tool-weather";
import { invokeTool } from "@hagent/core";

const apiKey = process.env.WEATHERAPI_KEY;
if (!apiKey) throw new Error("Missing WEATHERAPI_KEY");
const tool = weather(weatherApi({ apiKey, language: "ja" }));
const result = await invokeTool(tool, { location: "Yokohama", days: 1 });
const rain = result.forecast[0]?.chanceOfRain;
```

get_weather の location は地名や緯度経度、days は 1〜14（既定 1）です。取得できる日数は契約に従います。気温は摂氏、湿度と降水確率はパーセントです。現地時刻、現在の気象と日別予報を返します。単独で利用する場合は provider.run(input, signal) を呼びます。Tool の制限時間は 15 秒です。

fetch を差し替える場合、認証キーを含む要求 URL をログに記録しないでください。mode はホストが任意のキャッシュに渡すための入力です。標準の WeatherAPI 接続は毎回通信します。
