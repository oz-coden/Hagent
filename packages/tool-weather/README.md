# @hagent/tool-weather

[WeatherAPI の予報 API](https://www.weatherapi.com/docs/forecast-api/)、[Open-Meteo](https://open-meteo.com/en/docs) またはホスト独自の WeatherProvider を利用します。

## npm からのインストール

Node.js 24.24 以降の 24 系または 26.15 以降の 26 系を使います。プロジェクトのルートで実行してください。

```sh
npm install @hagent/tool-weather @hagent/core
```

次のコマンドで `function` と表示されれば、ES モジュールとして読み込めています。API キーや外部サービスへの接続は不要です。

```sh
node --input-type=module -e "import { weather } from '@hagent/tool-weather'; console.log(typeof weather)"
```

## Open-Meteo

無料の非商用 API をキーなしで使用します。地名の場合は [Geocoding API](https://open-meteo.com/en/docs/geocoding-api) の先頭候補を使います。同名の都市がある場合は国名などを添えるか、緯度と経度を指定してください。座標の場合は予報 API だけを呼び出し、location に入力座標、country に空文字列を返します。

```js
import { invokeTool } from "@hagent/core";
import { openMeteo, weather } from "@hagent/tool-weather";

const tool = weather(openMeteo({ language: "ja" }));
const result = await invokeTool(tool, { location: "横浜", days: 3 });
console.log(result.location, result.forecast, result.attribution);
```

- language は en（既定）または ja です。現地時間は現在の気象データの対象時刻です。
- probabilityKind が daily-max-precipitation の場合、互換フィールド chanceOfRain は雪を含む降水確率の日内最大値です。WeatherAPI の日別の雨の確率とは定義が異なります。欠測値を 0 として扱わず、必要な予報が揃わない場合は WEATHER_RESPONSE を返します。
- ホストは予報と一緒に attribution の出典・リンクを表示してください。要約や加工を行う場合はその旨を明示します。[利用条件](https://open-meteo.com/en/terms) と [帰属表示](https://open-meteo.com/en/licence) を確認してください。商用向けの有料エンドポイントには対応していません。

## WeatherAPI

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
