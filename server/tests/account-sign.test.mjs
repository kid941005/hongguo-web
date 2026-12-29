// Tests for server/account-sign.cjs. Run: node server/tests/account-sign.test.mjs
//
// The deterministic vectors below were copied from the openhongguo protocol testdata
// (libmetasec_ml.so v04.10.03 vectors), the same vectors used by the MyDouyin hgsign
// Go reference tests. They contain no credentials or live traffic.
//
// This test is self-contained: no network, no external files, no account data.

import assert from "node:assert/strict";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const sign = require("../account-sign.cjs");
const internals = sign._internals;

// [url, bodyHex or "-", unix seconds, x-gorgon hex, x-helios base64]
const HEADERS_VECTORS = [["https://api5-normal-sinfonlinea.fqnovel.com/reading/bookapi/search/tab/v?query=abc&aid=8662&device_id=1234567890123456&iid=1234567890123457&version_code=74332&version_name=7.4.3.32&ts=1763460000&_rticket=1763460000138","-","1763460000","8404404e0800f6030cd5f47e8608297fb2ddb2c48bc2b0975826","1XzNUi2r8kKRJQp9+56mJPL82zIHMvzd1XnT6Xd8B/srJo8r"],["https://api5-normal-sinfonlinea.fqnovel.com/novel/player/multi_video_model/player/v1?aid=8662&device_id=1234567890123456&iid=1234567890123457&version_name=7.4.3.32&device_platform=android&_rticket=1763460000123","7b2264725f7363656e65223a22706c61796572222c226d697865645f766964656f5f69645f6d6170223a7b2231303034223a5b2237343231303532363138383439363637225d7d7d","1763460000","8404004e0800b3e42f1f2a722d543b923da09c55ea6256937041","AhIPa+9QUH5Hm3IP8fv16LbOaFXjl1vSLBMJYZNhyrlBeEGg"],["https://api5-normal-sinfonlinea.fqnovel.com/reading/bookapi/search/tab/v?query=abc&aid=8662&device_id=1234567890123456&iid=1234567890123457&version_code=74332&version_name=7.4.3.32&ts=1763460001&_rticket=1763460001144","-","1763460001","8404404e0800852e6f48f47e8608297fb2ddb2c48bc2b097d8e0","1XzNUrgMYejk2RozoF2qEYt3mlQHMvzd1XnT6Xd8B/srJo8r"],["https://api5-normal-sinfonlinea.fqnovel.com/novel/player/multi_video_model/player/v1?aid=8662&device_id=1234567890123456&iid=1234567890123457&version_name=7.4.3.32&device_platform=android&_rticket=1763460001128","7b2264725f7363656e65223a22706c61796572222c226d697865645f766964656f5f69645f6d6170223a7b2231303034223a5b2237343231303532363138383439363637225d7d7d","1763460001","8404004e080055429b522a722d543b923da09c55ea625693f02e","AhIPa0x+fsdpECp21cDYTIUXiFvjl1vSLBMJYZNhyrlBeEGg"],["https://api5-normal-sinfonlinea.fqnovel.com/reading/bookapi/search/tab/v?query=abc&aid=8662&device_id=1234567890123456&iid=1234567890123457&version_code=74332&version_name=7.4.3.32&ts=1763460002&_rticket=1763460002128","-","1763460002","8404404e08002593bc1cf47e8608297fb2ddb2c48bc2b09718e9","1XzNUm3MZ1tsWiUNZCGVLm/AYxYHMvzd1XnT6Xd8B/srJo8r"],["https://api5-normal-sinfonlinea.fqnovel.com/novel/player/multi_video_model/player/v1?aid=8662&device_id=1234567890123456&iid=1234567890123457&version_name=7.4.3.32&device_platform=android&_rticket=1763460002125","7b2264725f7363656e65223a22706c61796572222c226d697865645f766964656f5f69645f6d6170223a7b2231303034223a5b2237343231303532363138383439363637225d7d7d","1763460002","8404004e080001b7603e2a722d543b923da09c55ea6256933008","AhIPayt/we3w/EDyzGwRlthUNxHjl1vSLBMJYZNhyrlBeEGg"],["https://api5-normal-sinfonlinea.fqnovel.com/reading/bookapi/search/tab/v?query=abc&aid=8662&device_id=1234567890123456&iid=1234567890123457&version_code=74332&version_name=7.4.3.32&ts=1763460003&_rticket=1763460003126","-","1763460003","8404404e0800f0df30fff47e8608297fb2ddb2c48bc2b097984a","1XzNUu08DYj5LgUsc2WcDg6ZmWkHMvzd1XnT6Xd8B/srJo8r"],["https://api5-normal-sinfonlinea.fqnovel.com/novel/player/multi_video_model/player/v1?aid=8662&device_id=1234567890123456&iid=1234567890123457&version_name=7.4.3.32&device_platform=android&_rticket=1763460003125","7b2264725f7363656e65223a22706c61796572222c226d697865645f766964656f5f69645f6d6170223a7b2231303034223a5b2237343231303532363138383439363637225d7d7d","1763460003","8404004e08009f78398e2a722d543b923da09c55ea625693b079","AhIPa9c1r45vVWe3LCrnFUjT/OPjl1vSLBMJYZNhyrlBeEGg"]];

// [url, bodyHex or "-", unix seconds, deviceId, envJSON, rndJSON, x-medusa]
const MEDUSA_VECTORS = [["https://api5-normal-sinfonlinea.fqnovel.com/reading/bookapi/search/tab/v?query=abc&aid=8662&device_id=1234567890123456&iid=1234567890123457&version_code=74332&version_name=7.4.3.32&ts=1763460000&_rticket=1763460000138","-","1763460000","1234567890123456","{\"PID\":4321,\"PPID\":1234,\"LaunchMillis\":1763460000000,\"Clock18\":766353820,\"Clock19\":16,\"Clock20\":-1072050540,\"Channel\":\"xiaomi_8662_64\",\"UnH\":2398682137,\"Fkd\":655280453,\"Pd\":-1533169987,\"Sts\":27,\"Lp\":\"2|520830913092|521433182354|2078052786776|1081701896\",\"Fl\":\"0|0|2523408538|2586339478|997724116|0|0|0|0|606600138\"}","{\"Message\":1327614909,\"Key\":1605379809,\"Packed\":1001584842}","pUMcaY0IU6PpNhEqn/ayRYIu0D/hJgABRIrq+LI7gWQLGIrRvAIIPwSXY9xA3M0E2DfldWKZ0dNtJpq3/O6lCC/rYMalYwB5VPLIpQWzunlq8h4lnmaPVTR1Z4bDYEHmDyCuPQMxfkZZTk1LQo4HAtS2KNlaqkq306h/To6qmH0vF0xyU5xSU3yy9LDS1OxcdFbP+rlIaYwlvSOUhRhHuWAbtwZ4qLo8FvEVQuWCX4uYf4Rj7/PKXrApRWNcF1+Z0IeLLAG+cHSX+sbqYif945ozQAgxYUXTPTERSltPJNcey7Ps3SMlj/dCFl48alFLxzUew6nBaS8w1SOC1EAonbrPltODKv+DUFOj1tx4aHEWADWj4E/ipj9E+bd8nMhjnMPBgqjnqlO5s6pUJR3/JcvUwwqmS8ImnnULgtllXlDWfxUvM/89fJNrJzLfLkzYatioYaVYH0lOyJREvSCdRFo1grn2+suaRJtZcekR7OkV2EFbpLgUkZO/T7LS9hsoCSsbq+lT5v+z53K0hBBa9MET+tX2f86CL8RXNbUPXDO1rUzxEOfEehm0rKMI0UWnOqYU0aaY6GUcE//7ffq4L55UFtGkEAkyGFlQsP0KMQhZu7zW5fDkvB60mOKxxPBDOZbIJ8zvTgzn0jPUJgX8NlnxlSx8stNMH0/hDrl5WrqsAdqBTSyJUcOx4dX094SBvR9mZOQRelU77oHBKf37IzFcTacrwBdjx3ddfXYdCzOMqihPLQSSfy9C8LIRRVVxS8j0uFnGwNmJTv8+Ynx8qQ6JpGe24PLk1nHFc8kVjRe6hnDaB/7hZu06VJJHq0aq49tDNiIK6UPB8Wjif/eS41nrUIIA5IHpPhmkK4JdiUePTkfvEvt/2EWLL/HRLPCTNOnqtyWadxrPUlM9IV+M0mVh1PgDiJBMcFyMl0ekhWpJywqjA+Z+9L1WYe+n+7LvR0lvbCf3WKQXOr+HHYGJQxnkLl306VKNonfTG9E0QQIYPLxqnpgQvNIZ/3QAeUudj8iYZIqyJJaHH1IciJLmZK1+mSnrnAZsR4VRjml9CepK80iHPtWPYcU8rVJ/zZOExHNFhA5lL+JE9kLY9xbixCfEeuQq145bfxX/+n8V//KwXw=="],["https://api5-normal-sinfonlinea.fqnovel.com/novel/player/multi_video_model/player/v1?aid=8662&device_id=1234567890123456&iid=1234567890123457&version_name=7.4.3.32&device_platform=android&_rticket=1763460000123","7b2264725f7363656e65223a22706c61796572222c226d697865645f766964656f5f69645f6d6170223a7b2231303034223a5b2237343231303532363138383439363637225d7d7d","1763460000","1234567890123456","{\"PID\":4321,\"PPID\":1234,\"LaunchMillis\":1763460000000,\"Clock18\":766353820,\"Clock19\":16,\"Clock20\":-1072050540,\"Channel\":\"xiaomi_8662_64\",\"UnH\":2398682137,\"Fkd\":655280453,\"Pd\":-1533169987,\"Sts\":27,\"Lp\":\"2|520830913092|520830913496|2078052786776|1081701888\",\"Fl\":\"0|0|2523408538|2586339478|997724116|0|0|0|0|128\"}","{\"Message\":593892428,\"Key\":1766845771,\"Packed\":594242347}","pUMcaY0IU6PpNhEqn/ayRYIu0D9L7QABhMorY3sngegLGIgR4YFibk1VRSVB64KWQv5NeyMM9+ci3qxvrac5V3Fx+oJuDjVnrhiEXB07KZU62wcAI2XJQCpXyC6o38auWTPBal0BKj9HHJ7ux9CfpQy+YBuvUv8CuZcDaya9O93D12ZgcuBJvUgKD0UXzBQyHfq1efCGULF39Opqa60gmc0k3WPhnCe3bpinPT32c4rItYIKuRcoL+wxoo/VBjzv8E99XNjHm7vG+E5DyNw0cuJoEJ9WwhpA7vXkkvmtGCwM64FhCo3OmnEV2ZkmlOn1UvZH9JTgxGjWambVDGb442Ui9Pgzg5vQK5cf9bxaVodPaM+ZRnJkZ7u1N28hs+chcaVh/qKAVHBOFLzNRIDrol8cPMG8SxWIfPN+LRS+9HEVURcbMZoVA4iZrPmhlUzxv9uYXBP9swk0nmxdIvwN4X9c7azgAh/ZhktNK+Yq7EzsJS82KZyjiiRyIQcQMipI7+s3gDkFWGwRQkEfdoPh5LDffyar4NkLhBXh0qgfGIEPDou6RCsC+LhyeNZ0QhHKnW2oeFybn9tN/IjwSV2eEwlptB8b6n56v9jSjg2lV3uYc/suFIT/Khkj4VaCXjqmdPKYijqQLOO6YtvbkzCzAS3waVHq3aNKc75HdaEp03aH7XJyHVITsUraNM92bJVF8kRgOCMYenYmpl1vuaK4LN6jIk34saK7QAj/vc+5sKfx3FSmNii98I+7xCniWPLK7W3YtyZ1F6wmcqNbuH7dl8Z2S0iNXB/s5wTvfbJhzG1QqBdAoQXBc43o4lm8vnztv2f6SZWy0NCSIyFTqMdxyJnhoBXnD54ZhL0f5Oazdbrs680AAg2x8FqMfPxRJ9tzkumcHxW+Ad/n30+jLJ/Oo9S445OkzHD1EfugY3MwhDc6SE8NOKMy4AG7WhdwbI9B4ZBXioZLK0YBieRxZHnWtZvb1UJ0tXPlSl2KBo0xTCxpEI4jbdES3wMR3/cptl8m2p6dEt3OC/EzeWV9VwNiDfrYkMgKIKM/PrnpycLkc3Kg9yPaXNs1td9/1uNRr03rPbUvCdpEc/n6+g94/cVO9o4d//2H2//9h9NPaQ=="],["https://api5-normal-sinfonlinea.fqnovel.com/reading/bookapi/search/tab/v?query=abc&aid=8662&device_id=1234567890123456&iid=1234567890123457&version_code=74332&version_name=7.4.3.32&ts=1763460001&_rticket=1763460001144","-","1763460001","1234567890123456","{\"PID\":4321,\"PPID\":1234,\"LaunchMillis\":1763460001000,\"Clock18\":766353820,\"Clock19\":16,\"Clock20\":-1072050540,\"Channel\":\"xiaomi_8662_64\",\"UnH\":2398682137,\"Fkd\":4083905108,\"Pd\":399276915,\"Sts\":27,\"Lp\":\"2|520830913092|521433182338|2078052788144|1081701896\",\"Fl\":\"0|0|2523409778|1915578518|124225872|0|0|0|0|606600154\"}","{\"Message\":1327614909,\"Key\":1605379809,\"Packed\":1001584842}","pEMcaYwIU6PoNhEqnvayRYMu0D/hJgAB6Irq8KI7AVIBGPmCpIjVXKgkMqd7XwXe11i+uuRt9e+4JU3J7fPtJjfYwAZiJkj7CWloOWA70qf07Vo861/Ko1elw/gNgylDuyVRBObSpXxxADkgPMFqI3G3xPxekJ5McHUQXAxLKERmgeGPMoNIej6I4hHsRVT+0hSYXAg4492q67AMIzlhnGRc0fDOuhla+LQ8Sr/f4jZmZlxwPoGJMQsWeqFOQm9kzrMtPmIcVygLXWyXPqU0JPzCLN86d02G7gUCzSe0pgt6a3DQzjz9RdkKVEYPeJ8QSh/BIFCiWtRMiO+EoRa+Xk8uDWy4w7R9eG+osf0XfaMuPO16Vwx2QL0pEcie6UC5M2cMU2qpm69uhkl/nu7uuT8YGGtHJBmIkYSWHLeDRrmw+h4PJKDXfTCInM2qE2nNJLCsavigbEm4YG7ot8O5hyliyFF6AZGWY4Gpz22cBTj1AW6YiJ9A3xTiJVcmyVcwhEDer41zgj9QR5EIB68pEd7BcNAhwwdbmTez5kbks5Ywa+b9zwIr0zRZ39TBdabfWYqVyqQiMg4Q2aRkK+rrhu0ZqsKhMh6v4Py0cU7RPcxiKSLTtmA+2WovEVS6ZeVPbT9Ieb8tpJq4jRvFh/zTd7uoOGskrIpzWFUPVBwZJeKU54RSKFNYy9lkUK7fdpzBpojC95UMQrqddSK4ArpBonqOLdVZhtKM/LxPJ5dP5wE4Pllr/Ka14zdp0JcaP4iyoVPzK8WU/9ELreM6L+3CzG5mOvvl2esGybT1PvKMG8/ve0MlClCSRCIZA85XWOgjAFA5kRQfUrbGOdRMf05eAZvQ9osvgfh8BCKyp/V1RAJfihASta53yMzIrSHVZj5dkg2ryJ6DQtBZTDRRYTzbiWjLvRLFDVoh3vBGmoBPu8sOKyc3WLO5Buuw5MX0mOS9JhiAtFKT1MNM3dAWjRYqS3nwgYVM4NTCU5SjDsmDTkquWT9CYDfK2EGQHf1MI2Ji6iG8qcCydSJWfHwN3U5mFj9RFgmVB/LLbRkaLrbK5qMG/dsEq/plBLId0aFFOdZ6FheDD23aDGRR6CYxYXOo32Fi5WW3ut36fxX/+n8V97Bf"],["https://api5-normal-sinfonlinea.fqnovel.com/novel/player/multi_video_model/player/v1?aid=8662&device_id=1234567890123456&iid=1234567890123457&version_name=7.4.3.32&device_platform=android&_rticket=1763460001128","7b2264725f7363656e65223a22706c61796572222c226d697865645f766964656f5f69645f6d6170223a7b2231303034223a5b2237343231303532363138383439363637225d7d7d","1763460001","1234567890123456","{\"PID\":4321,\"PPID\":1234,\"LaunchMillis\":1763460001000,\"Clock18\":766353820,\"Clock19\":16,\"Clock20\":-1072050540,\"Channel\":\"xiaomi_8662_64\",\"UnH\":2398682137,\"Fkd\":4083905108,\"Pd\":399276915,\"Sts\":27,\"Lp\":\"2|520830913092|520830913496|2078052788144|1081701888\",\"Fl\":\"0|0|2523409778|1915578518|124225872|0|0|0|0|128\"}","{\"Message\":593892428,\"Key\":1766845771,\"Packed\":594242347}","pEMcaYwIU6PoNhEqnvayRYMu0D9L7QAB84oLa3sngbkHWFfOnx6tdOk54RIt6hck6RBMu4X2p8RKw10bDN2ENbjcz4NIBQbicyY6PKn9KkpWtlPoMdrnTzDR9IbIM5DxZCR1URF/5BZVYE5rKrsYITfumfroCGcRKacwjS0YvEEnD2eetSMBNnwpaov/8u8UXCUrquD4062UzECfTIRvvnxMDbvjAoHG6TRvyQOA933r6kUtLkHmqhMOo/ZurSgp41CVVXnIgWsn5Mz0ortIcR7Fk8rAvELRqgF99QoA1/5ZWOv5GZqkvYL6tUG1I9TKru8BwWYnNaO4R+DxtizdhSC3PiciMT5uk7XCd3ppQPkmpuAhkVcRJgOy1pJuL0e3ZJia2/MsQSPAsgrdMwifnmui/GqgA0L9BbTO/vvxlr4Iw/8ReN3nVvWimRbwN49KJq+BF2Ei4llmvxbgeK5k48eYgqwUpg/6jhW2PT6BCAXDGCx0Od2Yl9YT3Y6Z9JqMuBbg5GKw3dRSM4yxz9tZzmjgz+s0UtQSSI8AVHwAHZnLU6xpOogUklOEI1W8hP5opMX1ZTB+TafBp9+SAmaP1z+XKKJr7we1t9SrftJIdHDs6uKAS9ONF2PGFcNjoeVSbW1yUY8F3PbDvT0Omjb5Vuysyf9+lFx7QgVIi1SXiFF0Vlm7SywXKItO0HM20blwfhR/D/qG5P/9wpjyEXsSlrC1zfs5Crmdm//0tYHQOFufUFMFLVdAcQd9e2HnO+XQL24Huni5El+jDk8fzwI0C/oIfbwZbyt9ZvqYh82XlwbBzISPSxxy8GMfgsLB8xgEnRxefokOMGSWtJgYep3UPJy+Riipa2qdVbznL0FEoMTxPpc2+AuOBBmhS23s8kLtHwiOU+qQSRcGeJZIqAGyKarWu9BYjDJF/YZyZbQ2HXNx0d2QyrYMuFOGgk/lCEynCCc+ELqhP6I0SDzqbT90X6vzZ4V/UMX0OUkf1hZCTVKxLjf1cGGhES6fKN/31pG35fVJFysC5KtTtacV1f8AW2drTw9zJ4r5/G+YioqEg3CvJB7Nhe7zXFBi0mu2/VdCS6ndYmgYIlMXRyT8gp1FSkDb//2H2//9j09p"],["https://api5-normal-sinfonlinea.fqnovel.com/reading/bookapi/search/tab/v?query=abc&aid=8662&device_id=1234567890123456&iid=1234567890123457&version_code=74332&version_name=7.4.3.32&ts=1763460002&_rticket=1763460002128","-","1763460002","1234567890123456","{\"PID\":4321,\"PPID\":1234,\"LaunchMillis\":1763460002000,\"Clock18\":766353820,\"Clock19\":16,\"Clock20\":-1072050540,\"Channel\":\"xiaomi_8662_64\",\"UnH\":2398682137,\"Fkd\":4237714359,\"Pd\":1431201792,\"Sts\":27,\"Lp\":\"2|520830913092|521433182386|2078052793224|1081701896\",\"Fl\":\"0|0|2523410762|1244752022|535117877|0|0|0|0|606600170\"}","{\"Message\":1327614909,\"Key\":1605379809,\"Packed\":1001584842}","p0McaY8IU6PrNhEqnfayRYAu0D/hJgABu4rq8LI/geMLWLHKbAVQ/sKiKipeevoF/kEPJML1kmt4+EAmvnMXfINSYt6bnqVPDhKVJxY1KWW0JuWGCDG/P1cQTyv2LsywxhDId0fVbTqrZWiPUdZkSagUMq4r8u+kcESFDUIBAdo4gOSavJ+D2PErTcSoD214J5RJIxmYjt06UNuPOtFXuvrcTodeHyBt8se6DAJzQ56dSGF4aLQbq0jZWDphGTbc0px8XcmvAOIzbdbRW09nFVbBmLQ8XbsY6Qx2q6m5oSGUbS5bxRxkrr6nw2TeA6R92j8ylAd73ji+8qtvMyhop6r9NDUaDHW5Hq93zCD9SOuiL/jgucaHBpGRAQPRXTP9H00oT2+aCOOeev+1nyvAlhGRp2rBEDMOTuuvRYP8aHidXT9cXqOIhaHDVMETxUd1AjZ3ydFDGxKQ9bs+tWaXWqD8ttN5oJpukhkb4aPzsT1o5+Wh12lH+jcPLikt/PBxFAod5JHPem+rt8gRFyM8NvkU+tLOteC9wEyAM95Sb4VtvZRH7V7qgoRQZhFnGGoFQjvwc6dOX4rohX91ics9EOqAZC4JlLKT/N9Ast0FKTvIyNbU00crUTo6yJLC77goKhe1TYK3MofHbOYInZynd44OPzbGeUONYf0yZquR7z81MsoU0V1+/4MVBJ6TA4JN5RHOLyZeTi88/BBTLrtckA88LEyVnF+VuLoCNNkpF+c+47BwTFyzTkVCmuFnhQnTKmGauL/x015aV+SPgsqpjQLN8hHLReiZC9IFkJbOrDO6qhHlXz2ni0jKtlXX0C32aEM4ZbXZmi1Dh6Va/WvolLhR5JmsrC/kiNGoA99f+trSwfbpTQODx7l3vBFqb4R0H9cOX01o7bc2K+13GWdFt3fnyosRCooe7Gq5BA55VCMyafbmBZPX1APDd8yQJS/FmeF4fJwaQ4Y7uY+DbQYFpspX4ef5CFri0UvdV0nEToqjeSPT9CAjjXQdIYa5gl34skRCKlvrPi/kLAzOUve/0WrK8dznIOQv/b89VKNlj9YVJSvmyMO1rpFhk15/zZOExHNFhA5lL+JE9kLY9xbixCfEeuQq145QfxX/+n8V//KwXw=="],["https://api5-normal-sinfonlinea.fqnovel.com/novel/player/multi_video_model/player/v1?aid=8662&device_id=1234567890123456&iid=1234567890123457&version_name=7.4.3.32&device_platform=android&_rticket=1763460002125","7b2264725f7363656e65223a22706c61796572222c226d697865645f766964656f5f69645f6d6170223a7b2231303034223a5b2237343231303532363138383439363637225d7d7d","1763460002","1234567890123456","{\"PID\":4321,\"PPID\":1234,\"LaunchMillis\":1763460002000,\"Clock18\":766353820,\"Clock19\":16,\"Clock20\":-1072050540,\"Channel\":\"xiaomi_8662_64\",\"UnH\":2398682137,\"Fkd\":4237714359,\"Pd\":1431201792,\"Sts\":27,\"Lp\":\"2|520830913092|520830913496|2078052793224|1081701888\",\"Fl\":\"0|0|2523410762|1244752022|535117877|0|0|0|0|128\"}","{\"Message\":593892428,\"Key\":1766845771,\"Packed\":594242347}","p0McaY8IU6PrNhEqnfayRYAu0D9L7QABAoora2sjAYEEWL8mZsot2RQ65DcwZn/uBnR/UUzdhh1nBi7DWjg49sJFKSGS8vaX+YSU8QBOkQXXLhQFHo8p5yaECxzGPu86mttHPilW9HgnHPw1e9zjWDYcDsPnpCD0v/tILPmc1bGG0THR6InIWufaOzygxHFxP624GxIgarv9sUdDePhjT9+H7EYMDhD52Tk0yUnVhgQjKLsG0ECN86Cfkqg8bj7BEgyk3kUVsoQXDZF5dPfZwC0Mq68SDLDTGd97sCMRl+4Ig+cDk9d1DWUIJmWm4Hp9KJV5YhJuMlWMn3BaCu0Gl0mHxNYy6ektd16QeBEwsCTp9EBpMgEDD1lKqqby5Iwjinj2J/mjMiDuwbJod6S/LB+seVuvSRCiIP/KhBUf+qCVAg04IiPrP7N8qL6HZ7Ws6qzUpwj6juV2sF++QEqaN7okaxCHpYvYEuzECIh4rPiJWnFDPMF8q1IgwbY9iozVbXBlaYQDI7EyELRiCLXyZrV1LR48RG3CZk0BDbaukwzovPGfxxJGIYWiPcybJwP/Jm03hJRhECELcC5BIrfg+oBKFHuYWnw6vxjUfoT5LhSUjhhkW7Sn+DcMtotHu0gSw9tgNLeiCLDEQNChVfwbAL1z5bZRp+mifr5IDWG3501yeSNsvk2IcNkHSQl7RvFAhuDR0d9WvAoLe6aTBTvI+IjdZ+kSQtMBZJ+vgHa7SWp4XzMStJbWAe+ptFw3uSB7Tg9sMqb0m0udCPfXcLQzqvmyrqMxEMkWnqWr/uokLj9g+51jNtiwJQ4iN63M6dZrJTWePFrRvNzmvImnl2p93cUWeyaVg0gzA5+NHqNHF320UChydCgqSR7R0j7uk9AZNIcJxkfzPoj2YU+ypEroLFYyNZ6jcZ4fkK2TgJEG63r35XVjYd/uipb945ybSpWrsGDhryW7Dacsgf+h+UXQiXDRP2UifWeNFU9RKieYq7QMo4xuBd/KH00jiBuVjzJkm1YbGhDe8Ra2tIryznm2776VNr4GUycRRTnpycLkc3Kg9yPaXNs1td9/1uNRr03rPbUvCdpEc/n6+g94/cVO9o5t//2H2//9h9NPaQ=="],["https://api5-normal-sinfonlinea.fqnovel.com/reading/bookapi/search/tab/v?query=abc&aid=8662&device_id=1234567890123456&iid=1234567890123457&version_code=74332&version_name=7.4.3.32&ts=1763460003&_rticket=1763460003126","-","1763460003","1234567890123456","{\"PID\":4321,\"PPID\":1234,\"LaunchMillis\":1763460003000,\"Clock18\":766353820,\"Clock19\":16,\"Clock20\":-1072050540,\"Channel\":\"xiaomi_8662_64\",\"UnH\":2398682137,\"Fkd\":3565659216,\"Pd\":77815692,\"Sts\":27,\"Lp\":\"2|520830913092|521433182370|2078052794336|1081701896\",\"Fl\":\"0|0|2523411746|573925526|2539686290|0|0|0|0|606600186\"}","{\"Message\":1327614909,\"Key\":1605379809,\"Packed\":1001584842}","pkMcaY4IU6PqNhEqnPayRYEu0D/hJgABborq8KI/gcwBGLfs2UR90ltmVoahK3/k804JEXu3efAi5fN0zag03LUN7sOpvmBLGghQ2WgaIBIZQgreS/2ccBEv0SvGIdYfO1R7rMpS/iPduXuhVRacTLbp7UfP9iHUP/DzEcbHqdXmNedLKRquF1UP8U9GQ0JWYdnd4rO/6fs+gfL0vb3gU2MIUjAvcmqzxVoHZDSo7T4sa+sPc3lYSBxGiOfJvQ67ntVP/t2sLpY4J403zR9l9UwxAlp3a10fLTPRibPVWo49zYGEqjZyIFdadu8X3IEB6kTZ8UFW32s6n2e1l/HYhzTvOUXiMfakjzoUgZ9RXvtTtFYua5BlRbsdjdmVj2uPWh/nZfcy13fb4vw3jiezG2CB9ILTnrsyOboca4HYSRf3u1DDl3hvcde6Z33jCHtFWdKJYIwIhrc++z/qkfXlXjwSX3z716WYAIVv/LkIdlZ4VloPH5fqk8cBzDZN8LJlhHR8ryx/RhxysAsInmKt92pH80t/twG253A4+D4YX9zZb3wsqGsKIhYapFOxai2jPJzFs2jPEm10Vn8gJdc7xlC1aUk7YjGHI8vJgPFcjcXVrPqTi8iN7WOS5CklvY3VHhvbyMYUaTx/2IkFEIHAUahT8a+6Ba48WZM7jhG6LthFYloi1pU/r7xihBN51wznCBr7sfksrCzc5HJKQtf5YCvDte3nagRXT/mzhvlcntpe6xJfldrOXeRkFp0F3K8rTazTtB7GB+VNihSv9VfSt4q5qw3kzq8Wkp/03vMlVCscmShhFP32w8Wgau+wR7TLFImA5HdIVvq/p9qDAOnjTHXpZjddv+SLMLlRJlmO/DvRtkCtH0vt/viaEBtgTejI6cBX4xW2Yfd+l7Iz/bgTwmJH5M1GRJdtGU//BU3irgZ4Vc/+padX+RVijEu/0PBUW/cEPZvh+bq8wcOP0Pbi7ykk2SHilWMHVuWwgSqX9IBU0ihjmrwvYCZM++JTb4l4k0FWiSWeI7JYibAfN+lyNR4CzXXJT/lgt6BrZRrd3/4K60qybYTbn9u8ucKuj9KKB3CMKSzz4AT4hlCl97ySc5mdbQx8Rv/6fxX/+n8dsF8="],["https://api5-normal-sinfonlinea.fqnovel.com/novel/player/multi_video_model/player/v1?aid=8662&device_id=1234567890123456&iid=1234567890123457&version_name=7.4.3.32&device_platform=android&_rticket=1763460003125","7b2264725f7363656e65223a22706c61796572222c226d697865645f766964656f5f69645f6d6170223a7b2231303034223a5b2237343231303532363138383439363637225d7d7d","1763460003","1234567890123456","{\"PID\":4321,\"PPID\":1234,\"LaunchMillis\":1763460003000,\"Clock18\":766353820,\"Clock19\":16,\"Clock20\":-1072050540,\"Channel\":\"xiaomi_8662_64\",\"UnH\":2398682137,\"Fkd\":3565659216,\"Pd\":77815692,\"Sts\":27,\"Lp\":\"2|520830913092|520830913496|2078052794336|1081701888\",\"Fl\":\"0|0|2523411746|573925526|2539686290|0|0|0|0|128\"}","{\"Message\":593892428,\"Key\":1766845771,\"Packed\":594242347}","pkMcaY4IU6PqNhEqnPayRYEu0D9L7QABr4orY2snAXkDGHTFgeyv81UaKL+6vAVlws1IFg8MXbCgweYBdp2XbuX2bUyngMwyLI+X8hmDTjKr+JDJpgy78AvuSm4W6C/ULpr65nDuTOWg8TlLLWoCG49c6euz4Gj0hGg2L4HG6YB44wPBGBQyB7i3fm2HJmb1fqogeB7szNLHDK083oQXmMJQmArciet7M8ryhwdz0wKuTCv57Rp6sKy6kJpd0bV2BWtfp7dNqKCSSSCnPwXngat7rLEBnKWVtHbNYhWQ2wl5LX1+tHM5wV0HCOqenpca/a7Clj7ZLRxf+FTdaP+Gj4qrGWoelig6Hbwe4XlOja1FArxmzP+E470DiuIyvIhdd1u2fOEawXDZquzj56lBzoiM/1F3h7iv4ti/AD7A28STFEWKbQl758eFfVX1WfBG5LQAF+M3s8FwZvl34hYcyc3jnEgWU6nFGsGrmCeXRFC2+RE9bUe/Mcc4mpp5zmwQYVU+0KKrQtT8R0pK1XERMzzsZLMaGruQRGjEEJnSYQmQeJFmqjJWL6//I5nZ6qnhPok2LtpYBcYBgaGCw3kzXATWgrV6DSYb7rHAiQXgY5HxJLb1t07C+9A+QCCSjkpzyGCOsu/kdBN3Pnq0iQUWNwHho2jnrjFr6lGNyAB7JGFSVgRQvHs90WGh+jiBpPrwNtemhYLKCV3O/FnrmzWdxb4buec2b6B7Rnpo3VUP9X1uBAE6pcVbOrlST6IsoeFrjQM1B8SQ4LKdkzo4yN7OqQZMRDgFCiNBjOCdhC2W+H2+zaCuXUrJZi/qHrIt5dOx9vOJYKFoPGe5zz9JXFz/JYJWROHmWSlUWWpKvXk2/HUbF+fThEw/Q3eWT2ELSuBISZlpEZVV28cREemZVFuAms9rVHZgrRE4/YZhJPfIpk4WQplYz6YIPRRTmDAMbZ/UqMyRFKlDN77u/7hIeuNjMcTdNf3V8rAEBcakAZVwWParXjr/+x7EJ9HNZZ0jsnoE11c+svs+K/0yBY7tOUL+1B0fuFRSmzFm2zqwjatpIH2HvRC7p+OfONt6CB16rIrcyC/XxP03phW7cqUOvZTet4fb//2H2//1T2k="]];

// "hex(querySM3 | bodyMD5 | LE32 ts):variant:hex(field13)"
const F13_VECTORS = ["3fa96063d0ac15be4f03cab556eba5a6d17ffd548b37dc6ca29489dc8b95ad7dc8cc2755a73ff2ac70c9177b5c2cc23d796b9d30:0:f0bb5cac4471b8995a4181d9f514361a11f3af6f","e8cf1244df6cfae877aaf4578ee2a3ce615f908a76a4001a1075ff4f923c04bcf0c220d54895e7f88ec11d251abab04fac431c69:1:b4f2620f1d43a519a7caf575dce730aa53b143a3","c907d36bdb37e45e4546be58833fdeabe5e2869d6fa1d3c9facc55e2dc3aa95b4bd7e4c003a190bfef9022d6538f74f36264acbc:2:c0e63fc3b97d74621f843fffc43fd03e5071992f","b75dc6a55d4bd1c5cfd318dea14911a6fee5cead53056e74fc7cb36b8ce54f4149d8bd74ee22d7fbd90f0f5a3f0a0fd5b8828067:3:d67b6793f763b1013e53da30c718f7e50a1aaa6b","99e78856051984ef02e27c3f9db8ee2f8370a3b53bbb1ea4854347d611693d0f3786968ef7eab5c9e9eab0dfebdfeba2b204d080:4:fb9ac0c58c8705ddc724117e7b2ff99e8236d60b","7726ede5e1d4a6f0496bd9ee9c9bc78fb73a954ac3cd17d7869ea2ee647b7b631a37f77bcab869ebbb9a215327aaaf4e94fb3e70:5:a98bb813909f9e77891bc9b729d71f5749cf3c53","1dc64f38bc40021e2a2b4e3c61219cec99ce8eb555186598dbc7dc83407411f652fc0cb8a25bba5a3ffc6065675dd244b8709a70:5:1533220459c0e87ba6f45d54b64d34590af433d5","e36062702b8dda4c655ee91abb56a4fc86fdd6d151e5d865822cb01d9067b9f4eaf3572bc0321d97c42369fd4c3ff0b9577eb765:5:b94390621173b2eb4c34247a1811ca2710d9373d","d4af8542de4cd1eff60d1599140b49fc6d5ce429cb56c33211175a2c09a2bd66bf4e27df8039fa026c81de830a37aecb55cd4768:5:103002516115635bb4397b1de43b936a4b42e5f6","bfd8fccfd61a8a67db2988b35971e5986a06fca063477c948abae492da7bc27db57ba13d27eea2b11e98aa9d38b5004d0a7fdb69:5:48fced9ce15b54e63d28e6c04cbccfa79acbdb0a","01e04165639528e8048ed8aec3292d7a90131b96de6a8ff6d214a8284ac6f9aba361a899c0b4f88bc3b81ad77ab2f4c2db431c69:5:f44f386c337784e0dfeefc666d9ee81c0a95a3bd","3e02272b44d8b9b09532acb0013ac56fdb5d552a9e409410a0c1003d10faf0bee6596dae8f5ea6c2d8a5f854efd6d370d6431c69:5:e610d1abd936a5e155ef5224bed0721348e752b7","ba8cba29e119813a0d91110969f40c2f3618b33d54f6fd1d809f2b9ac4fc714b07b05a4ca605ab49ab885cc87647da7c3a73b068:5:677b705f6c8677acbef028b783b6a3859b281f93","6eb0e2d95a64e9552fee5dc876c5193930c6a542cb42dc6f8ab76969b07417fb9f863826f94e66ed2deb1e81f049c24dbb213674:5:9098f552367542f435909cda9d39749c82b17a26","b5b8d61826f6e0a90270afa5cf37a6f79770f742b9abbfa0c3422ed0fe953523bfe09886d4aeeba112eee8435dbcb9aac12effeb:5:dcb2c484e96ff313bc66b851aedd54319a95dfa6","4103ab48799802e1c9ccc56750b1f499b718dd6296c4266310ac7be804f483a2d51b732ec44248ce1af9f6f25607622b6e18f867:5:0f9a18cfb317e23840168bed0d9908d652585030","895bc1dd9b34a4394158c913156a3037d0e0636e4390433350f5ad4d2cd567a5cac073c46a63ea083d10bb782a4c2015d3431c69:5:a101db5deee36a8e2f17699f0c9b2dd442c9b12c","38c7f82f1c83f708aa457660204886965fd14f43063600e43637e0bc4eb0b38cae11c24bfe6096493a60f7ee80f95c8eb4431c69:5:75b08e08f3216d3ed01650475eabe3f7091ceda1","1bc1ffe07101ce116efeabfacbab701aeb4fbfe380538bb18d0230b847e938728f91f71373850f22945fd1c9d2ce8003392bf36d:5:036c46298027bfe712bcbf7d7f948f7200aa367d","629a903935ea449d47fc0dfb29fae31c6f5d112ea17e55285860cdd75b2a753849bbd8b2088fedb1479314d4d6f9f53e00e0d16b:5:49c53b1793cf51e14a21f744b228e70c5a275aa4","c498a5feb4adb9436ba33934c1c8b1ec93d4a356e219901c9da216a23a3bf78522a444026a6e127062d8ccf794ec4151fd9ecb6a:5:36b622e28f674295003579f7dba557afc19ad469","fbf750d1c11024d1840cbee84049eb701a9c042285a40bfdb049a194714981e13e7c50203f2ed3830822a73f6308a97c92606b3b:5:60bd8bae2e4fe8efa4031f1c482017978a18596c","ebfe5cadf33c000762109895f9af237ba2daa72a095f46d1b5db978f8a4ea3db07bab3b403c052eea1f645c1164f12361064ab13:5:fe117a8a25f2d26dc1ddf7021cdf23935acfd5ab","e48779a0364638d34e549a6c888be1760c6fb3fe2bab3db147cf797f986010f347bc837a91d903b1fa08c20c0456796bbb431c69:5:7fd4e3a67f4b0e60e4038c3db683756d89cc5d8f","ef0d169e76e206e550104a199273457e5a0314d1cd07437503f3356c52b1306f79764ca9e39bb262a24c6006a6886ef2a2431c69:5:60c5f6fe79661d16febbf3cb1858fd691367270b","938cb775737fc99bd354fb64a28bab0c831e52feb846ffec02aabdfb8bac5890be5cacd59e6905ae9fb91b994d58bfadbee6e4c2:6:04456a2d272140e62eba4970577b55195357b628","10d904e73cd1786c8022f9fd19d68a533403b7e01ab7cc043e42ac1f5639928126376c5778108a621b7e556a35f5e2dd4a9f297b:7:d63fcad2954b58fc67b33676a437c020c3355855","bf25a347253fa827c4115c33f83f92bd0967176a6e594185fd7763465ced1fece031c03d94c41aa7d778a83d9c0cad631108de68:8:ca5ec5b757d910888f2ccf794e3fde4592f718de","07993a78049ec5b52c72fd4be75319e594feb578e8091e5a4bde27225a7f76b4a7ee262cd001a0c3ded1bb5f979b80a60a499db7:9:d1b27ca43a3ae7500e8f9beb4ad7c01149943794","6772b89de18f3ad2bbb092900cfdad1b27b33c27b9bb5cde856c0a88203c935e3964e0c20fe825d156a2caeaa4227f36c25acb3c:10:78bbb40dfe93ac92917c3d7fe2c67c7783ee6e6a","47e7b0658f25e45251db18f7a0c15f83a4a6d2bbe5b28196b8c04d263b50aee4e284c1517f74c818af3d4974ff8b5cc9a586bc6c:11:1f562500be5f7179b0740bdf4a1e3944d2055c2b","2f93e6a829558cb92d9bf1114ee7e87d0d6942e1ec3bb789a7a2b5bc1eb87b28bf139057eaa4b162aed4016e99d44b1c006f4a67:12:ea52b57a285f77fe0d88832dd05431040149a450","113ead29810a18a113bd29d54667825fb0c4a318e18087cc03e1d33ffc580b27350f565551e00b0046260b46ab7433f3f0e8ed6d:12:1b06ab72a39593f2927cbef97701cae7c060bdba","797ad5fcedd17ddc3ca34dd3fdd3726420ac074ac98f0cd0f1c653e5925e2d25490976c17e2e215b00a78edcab641f0e3191fa70:12:f44b67b54bb362be5663455a7db1732142657a81","e72096b67b81788eb8f4ccab2dd98b532d9f15ac72adf74dd59ff2da96a820e5bf13750c19fc754ace2f6008179b42115bf026e5:12:28614ac903b0a2a4df77b31d2abb98ecd2959a11","273e5a30d07e1f97896e874d0d06522c64e3e1b1c5c9ad98f751c106366e9c46a5d287c64ec4a6d1e82361c40a7162dfc918af6b:12:761261aaeba882cdfea6960c555ef01403fcf4eb","560da074a1117df1d57a807f5b3dfb53cbc06853e50bccaca6bad0cc4642140ff70cde8433ff8039a9723fc07bf480c5a3431c69:12:fcf40a777669551e7d2cc2511ea81207c847473d","8fac3105b01109447c80354f4f99737f0094c059d4a00038442fa04dd5e165876a4b7b3825ba1f35401c5585b3c56450b2431c69:12:dabc802f8ee8cdaad1569e6705dced1d1aaba5e8","c6ec84ec1a7654ef63009092c6fe027b94d15ab91d39f2db5191527f06341282abb81f31be94dbf0f53e7e75b9702849a7431c69:12:ba2db31dd50b8e1a939ecb8dbda3916b8b74da76","abc464c5f34647040d61e8dc9d948f1b23c6a0edb46a452f7ba5779fce4d757ae7253cb2d93746b3695493465ccdcdf76142e36c:12:fffe2ac127c4cacf4a3844b30da4502e9159027d","d4aa50146d2535bea038fecf61baa146c8e83fd11182df01060a7901b6d3de9ff1d99fe4753d513793e9f06f385f24a2ad431c69:12:c6dd3415575a2e06d24209c9119fcb485ac8b1f0","9ece71d8f004b4b012f4fdaef72e57b62754eae19d4b464411d09d853cb5b2fbe14a9c6ac2efa808da572a4829d65c82b1431c69:12:14d9b7b48d45aa09daaed9563feb27821bcb66d7","2e246b69253206ec3df5c77bd9d3cd1f0730b4419165310b35f8df6b296148017a07965684c4016033c991437bf2a0eed13ea24e:12:0de48d411670ae17f4ab4bd1161e9ebf908f98f8","e39d7759db132234fdd94965d90b473314de1de8e006115e17f7e7abf394ad42310741974f32796c6a9bb43b1f41a0c8a2e2d944:12:4577049b4ce50be1ebed201f9b019a1e932202d5","34b8125d2774b6c0e81f422e80338dd4b807141fd3a46436ca46bb180065096ca41acc23c78fdd51620c14c09d22ac03c5431c69:12:1a42293429b8501da489722a8dbcdfe4139474b0","1c9725aa8579fa8f565f4b98c57d5ac2b5d778bdc00c322165a0991f7c73b529d8d8da9b95fe7e992fe7cad635ac34b5f56a3fed:12:bc741f92e30d64bd9747c113f0dad8fd1999721d","1348c3636e383aba82575c853aacce71d946e286c68de2e21df1f095f3807a44acfcee506447f45f6020f98c48dda027c3431c69:12:11d3b9cb4857fd55fa38e8985b3f5c721bfbb897","a45d07bc6c49b56b9b5c5813ae341119b873b9a18672f765c85bab0384189c092c3c82d8371fc6163f040bbf4b470f72f7478c66:12:d5689e14cff3b776f13c8ea88c43ef901a91437a","f12481abc537ad94bce4c76dbf2e959e0e9034755912e33febd9b26bd5c31ccf508142c5b8cfe86271ae1403d6d4a999c4431c69:12:2ecab2c8e713c13ee9b429d5ff327543db567ae0","60d494246563cde9c23447dd901ae05dd172ec6c06db9ba4edaee069d723004e921b0c0076745c8e0da7fdfdbdc3333b3fc66c6e:12:346205d60371f41f912cb3518ffe87b590ec98a7","ffeb01ca878d130c7e247e3b42cba5c7ef5606eed20ca237a8c06de5a78bd1c903194fb1e3c3d25a1ef364ef5a9cffb657244369:12:8e09302381ca897db5de727d0e53cc5dcae9de00","e0f6c7e0498a6faef21bba199ac6bb1ba1d98e0608b72db0e59431b709854e14d5885afe8195912308a04135dfb945380eac359f:13:1e35dfdbee3df77eca451ab074f209fa18aca499","084ac9d5cf90d2a805d77e0a779e07a714699031fbe39942b67b461372f4855b6d53351728b3627b10166959616da6aac8ba3a67:14:80e5e994e1879d16d3e65adb131542351ae2ce83","031f1c4ef5d2e6589ecfb5d3c0ef9344238d00a9daf4158d7055f3ab513b14a7bb1cf41d939525cfd262beea299d6256d9431c69:15:5509f4e94054cf95b251cf72b9181cfe5053badf","e70d289eafa40083928740f020b27d66efeb944bba48cfb1a504689568420e9a9517df1ffc7dbe7e2dc5919955102cabd07f5c0c:5:27993a4441144e160e51934b911e8ebbdaefc2d6","a9e3bc03f2e31f1374b454b5b0b6ff6e6994750c7c1ef1f3428003b1472d7ebda8220df014cca82df2f3c76519d0c2ce5d983195:5:dbb26cd3486683b8d7b98abb5b07697d41b41f2f","4909a0aa8155978ffb9d614e33c6021571321db9115c9d90bfc7c4587bf7fec0464fd85360efd214621e13dba72955e8a4431c69:5:a3bcdfe3e63dae314e7695dd5d720b6f032570c3","aff3437b3e0638e1e6c2c080b210290260a99b7117f271c412321cf2d3e483c12add457eed709419647ac3891b71cbcf264aad6c:5:9260989e6c2a4d78c417528ee7517231ca2905d7","d3e2975e98841417ab195e42f77d4322eff1b6c7f5db1d4a4778a1dd4ad4d922bccda4e2f6ab6c72fd3b3b3d290fc831c2084f67:5:18247fe199c57bd017c609f6508283a6c1f48491","b44b0bb06a157f123b41928df58e53256b3719910ff857f2679d4689011cb7433b365ad5794d144136f97a0e9b404e83a5431c69:5:d4ff1a6e49ee7d0aa350495f5908130dc94a7981","96ba9064c1cc882661991f442cc6854e36ef333e52f7c3aa270ca1b81ba661462ec90edd90474f8ee4634624c5e24e6258662792:5:06a6a07fb5aa177b72e4dd55189c4b9640449306","612d8e332a17cf86b0056b4c625fd586d3a0c8ffb5835e1e6de4c77ceccd71b9f5a1c4482b7228ad73405029d4941e36a96c3d70:5:45423d6a22c157d8be5c29ae66feb9db1a220b30","f156a359418dbc0a539e7ed320cdb3e48f4d66140138de299c2f3561848423c07f5d8797c65555fa52c3f5e6e335a7e2c3707a90:5:3abdc608d5d7a0a518b1b613b0657e66914e9867","a467173f4c260f1128c7ca834c7011261d48a4480e3a14b42377a914ba4dcb2fdb67db63fffd5d84b58bc4dff95ab172eff26b50:5:8e7e0d7e66a45c48fe583bb4f7e6bef5806d8b45","059b83a6f2f63be157187dc9861bc849bb879fe1718e2865714c593abd98e1139f345777ec192e0f0a6e33c800aa8372432f946c:5:af9a5da32d09ef5b071eeefaef1c6c53931dc023","4e1329c58eb2872dd805a9ee637cb36dda1517828aeb0f2a29ec22df49e0ff77bb967323ce1b85fb20f259e8c68823643acce672:5:f21861b524f282b26abba94c1c49b7481b4b22fa","65f442580c9584fc251a08d8a37d400802b01bd91f733125e131579fe4d79fefca2e72240e73ed7bd819ca036a7ec2afacc57f66:5:34a5fe29b39c685d6f003d3f9dfc1b901812c080","fe62022e8c0a19e78677c8b82d39810ae7fc77d257173fa98325f1ec8bc1a9ee5a5658600f7eef9351e51718e6c27312b3431c69:5:0348f30ade815e4f933bcc8b95c8f7d1c8a43ad1","5750137d8dff54e1e65aa3d13d56fc491985c48e935526474287ae2222885272826e387ec178bae5093ab064ad09697dccc15150:5:0f63a9d4a6fffcbaebb860a5ff788bf7d36ba3a8","d2765c958b708b23e5ce789199c5a4bf32905f4ca1716897379d5136b4492acc4f3ae7af6b1352d62e0a9dc2fddec054a745ee6a:5:934c4ee90b77490017da678f9096b18781971e4f","44ff020611611a1c84d81e396a4b17aa1d684b44a5b9fc5ef9935b6bc540d18a03a096c19a0b799dfb321db2c893c1cfb2d6a310:5:a6f65b45b229cfbe7bf02bb7d85f02489a032815","d0895102c97af7f00a8a38a73e23705e7be5fd563dd567c98048facb3f6dba73b2937329f138a33c2646d2fe48e83edfc7431c69:5:e4b6a7074bcab128f79bbf8758d2485982e4d911","ca1019d3a11b41aa3d8d3189d02e5b72bcee9062b290dba9bd871da24ea04d2cc87c20f3d73a8d9ee15eb8638db1e91dd1431c69:5:aaed0ca04ca1783d1588fd9fb10205df4342bb93","f886b6b49d58758b6fcf7656f81fcaff5a93ca0d673556122f065ad5ab3fa80b13d7755355be2162c0d6b5b53bb2d024b5431c69:5:57540395c653be160acb639c66c96dd08872d886","e7ed4002bf3826b4ac29cb698f8e998405c226ffc8b11d2075fadf46b01f530af883d0ab374f26260c5c86d568ea29cd306b4566:5:7010ec3202e5d19c099648a05771fab7912e3d70","1a07c7180f2943068d4b0a1bbf6700f152ffc2acdd085a28646de36d41a1e5647fa1f750c85acd50fbd9ac5e526901a2bf431c69:5:602eb37cbc3413efdcc739622e2a11924a1de9de","28a646dcd63bdb3f4455aa6792493ca2f3296dc2fa31b9c12d50df9a41b18f6abc5546fc6a9359b1062f182fe6b7c44202f2fd72:5:90f0e87993acf53e0893d1700ca7ec9f130e62cd","e8d67406318402ff35e36bba019e160246862cd519bb6fb87f0aaf6a1080d34e27b17267d40b5b9773534178c6ef48f7d952bcd1:5:df3925dd42123689e96202bd927efc9891a15ac7","eedeb8f87400da0036d86572e1cd4672fcf32040cb7a6277be8cd7359ace871b0dec587a02223bd77637a90d2307e3af4a1b89fc:5:e17502260cd8c312b378cd1c7ce409b6102d7c58","e932f6d3f5ca3fa608a1aeeb935d14f2f561270fde47ad2c509fef2a8ba11399fefd4c1d8930533932d594596521333f9c3a6a6b:5:9ce2b89e48b83a177b863de7e602b4de4ae44426","aec0f37410e67d8484b622d3b2942479a00c42a1fd78bd049f2d7679d1890ecad32c470871a4cb916b5383b51fba5c93dba8bf67:5:054cb5c95aa619727d41f8cfe0655f16d3c4e040","4c55c117e380ec24f255a591f3d7390d9d275f98733dd891360ea5c33ac8947977380247bf883e43f7ae4b6b27f5ebfd4759166d:5:9312c1cf4b9051222832ed7307da95a5d8aaa3d8","c9f2500005f7191bbfa0a5dbe867421a0502e28f748838f655c87ce9990ae3ce350b9c1e0af00d38311767c7c22ecf3e01f4da88:5:fd8a0e178e00056da1edbd0a74e6dcd890cd9737","358c8edfbd977ba51cb3af01e60516b0d9e704525333f99277ca9015f2f18fdee0b76d96150fb4ec89203c991880872dc039fef3:5:b164478e98b8e2d3a695477d8944798c8a9186cb","813c91f9bb6552653016e52d7e8b6343ea7f49393fecb67443ae20c4271f1ab6559aee01a18921fdbcf0667614815e7ca6431c69:5:0cca890b9a577bd936f491e146cce73dd3ba522b","7f38b105be2c1e317b42c51719616e33c1abb34e8e7531bd93ef69ed9142cdd782312b2cf70d807dcbdb60b5cb7b59742c68811a:5:85c6fcd19dd4a2538fd19505ae25643a9af740c5","3c33928dd070664f4951ca07e6bc063c83f9861af4a4ca5ff12e532756af3b94428d7efdd5b60810f42d2422bd688cda8827bc6b:5:3f08503ec1ffded85f07c9525e97a732594f6631","a88c355da1d95403d89bfbaa7ad2b75f4ea4d16ccec33614d9606694bd867fc575affa796d1d72ac826d327f1e6387a2f942241c:5:b418c8537044cfec4eef3d2e0299748dd378e979","3112bc8575f20ea9f3b309473de3ab7a5851c321be2a1bd24e7bd521fdb11f5f3f6613bc5c869765e785f44686a6ec3c854a2b66:5:ee9be87753408cef4a54467663ead88fd8ef9bf8","10d2168e7b3218812b08d7747a0ea1dc8be33a42d7f70bd6aeaa6a6b65c526c33bef9085ef6de6fdcf449af425d296ab012b276f:5:c337e608701a093627acfd6e3ca271a18ba98dac","af1b21c4f644495dac72b99156965af9b9a1a176d5c8a80d09a774e0778ab5406bdc16ff1a482c82328f3b483335a45ede431c69:5:cf0a4c5539b657e86a367ed9371a2ef81b81ce0f","1336bfe5b8e0aea192cdb9dbc27a652e31c2a452b2f579bf5cace8d35045b1befce6142c8798397b3f6723f88a0ad3a15ae2e424:5:7a275acb84f98b5c4498eb915e217783d3c63c1e","59fb6ac89c41939377501a044a58176c078d77aa515471f7a32de9262cf46baf8433e22d60647702fe1d960576aef1d3f6a12ab1:5:ca1296ad7550e712711afcb6cd99b42bd89346e0","d0ae149b826dd9eccbbeaffdf134d9027ee333de06c0c2d2816557ea8a94aaa963a19ba2ceb9e28ac3bdaff718a7df439f8ab265:5:28eac303ef393cbc4f9a8303ff673c3f9122b886"];

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function md5Upper(buf) {
  return crypto.createHash("md5").update(buf).digest("hex").toUpperCase();
}

const BASE_PAIRS = [
  ["query", "abc"],
  ["aid", "8662"],
  ["device_id", "1234567890123456"],
  ["iid", "1234567890123457"],
  ["version_code", "74332"],
  ["version_name", "7.4.3.32"],
];

const BASE_GET = {
  path: "/reading/bookapi/search/tab/v",
  pairs: BASE_PAIRS,
  nowMillis: 1763460000000,
  deviceId: "1234567890123456",
  versionName: "7.4.3.32",
};

test("loads synchronously as CommonJS and exports only signGET/signPOST", () => {
  assert.equal(typeof sign.signGET, "function");
  assert.equal(typeof sign.signPOST, "function");
  assert.deepEqual(Object.keys(sign), ["signGET", "signPOST"]);
  assert.equal(Object.prototype.propertyIsEnumerable.call(sign, "_internals"), false);
});

test("encodeComponent follows Go net/url escaping and preserves pair order", () => {
  const enc = internals.encodeComponent;
  assert.equal(enc("AZaz09-_.!~*'()"), "AZaz09-_.!~*'()");
  assert.equal(enc(" +/&=%?#"), "%20%2B%2F%26%3D%25%3F%23");
  assert.equal(enc("，！拷"), "%EF%BC%8C%EF%BC%81%E6%8B%B7");
  assert.equal(
    internals.encodeQuery([["b", "2"], ["a", "x y"], ["a", "！?&=+"]]),
    "b=2&a=x%20y&a=%EF%BC%81%3F%26%3D%2B"
  );
});

test("signGET appends ts and _rticket after caller pairs without mutating them", () => {
  const before = JSON.parse(JSON.stringify(BASE_PAIRS));
  const out = sign.signGET(BASE_GET);
  assert.deepEqual(BASE_PAIRS, before);
  assert.equal(
    out.query,
    "query=abc&aid=8662&device_id=1234567890123456&iid=1234567890123457&version_code=74332&version_name=7.4.3.32&ts=1763460000&_rticket=1763460000001"
  );
  assert.equal(out.headers["x-ss-req-ticket"], "1763460000001");
  assert.equal(out.headers["x-khronos"], "1763460000");
  assert.equal("Content-Type" in out.headers, false);
  assert.equal("x-ss-stub" in out.headers, false);
});

test("signGET preserves caller order and encodes reserved characters", () => {
  const pairs = [["b", "2"], ["a", "x y"], ["a", "！?&=+"], ["ts", "9"]];
  const out = sign.signGET({
    path: "/reading/bookapi/search/tab/v",
    pairs,
    nowMillis: 1763460000000,
    deviceId: "1234567890123456",
    versionName: "7.4.3.32",
  });
  const prefix = "b=2&a=x%20y&a=%EF%BC%81%3F%26%3D%2B&ts=9&ts=1763460000&_rticket=";
  assert.equal(out.query.startsWith(prefix), true, out.query);
  const ticket = Number(out.query.slice(prefix.length));
  assert.equal(Number.isSafeInteger(ticket), true);
  assert.equal(ticket >= 1763460000000 && ticket <= 1763460000255, true);
  assert.equal(out.headers["x-ss-req-ticket"], String(ticket));
  assert.equal(out.headers["x-khronos"], String(Math.floor(ticket / 1000)));
});

test("signGET headers carry gorgon/helios/medusa and matching entropy", () => {
  const out = sign.signGET(BASE_GET);
  const h = out.headers;
  for (const key of [
    "Accept", "x-xs-from-web", "x-ss-req-ticket", "x-tt-request-tag", "sdk-version",
    "passport-sdk-version", "x-vc-bdturing-sdk-version", "x-khronos", "x-ladon",
    "x-argus", "x-gorgon", "x-helios", "x-medusa", "x-tt-dt",
  ]) {
    assert.equal(typeof h[key], "string", key);
  }
  assert.match(h["x-gorgon"], /^[0-9a-f]{52}$/);
  const gorgon = Buffer.from(h["x-gorgon"], "hex");
  assert.deepEqual([gorgon[0], gorgon[1], gorgon[4], gorgon[5]], [0x84, 0x04, 0x08, 0x00]);
  const helios = Buffer.from(h["x-helios"], "base64");
  assert.equal(helios.length >= 4, true);
  assert.equal(gorgon[2] | (gorgon[3] << 8), helios.readUInt32LE(0) & 0xffff);
  assert.equal(h["x-medusa"].length > 100, true);
  const khronos = Number(h["x-khronos"]);
  const be = Buffer.alloc(4); be.writeUInt32BE(khronos >>> 0);
  const le = Buffer.alloc(4); le.writeUInt32LE(khronos >>> 0);
  assert.equal(h["x-ladon"], be.toString("base64"));
  assert.equal(h["x-argus"], le.toString("base64"));
});

test("two calls produce the same query but fresh random signatures", () => {
  const first = sign.signGET(BASE_GET);
  const second = sign.signGET(BASE_GET);
  assert.equal(first.query, second.query);
  assert.notEqual(first.headers["x-medusa"], second.headers["x-medusa"]);
  assert.notEqual(first.headers["x-helios"], second.headers["x-helios"]);
});

test("signPOST signs the exact gzip bytes passed and sets x-ss-stub", () => {
  const json = JSON.stringify({ doc_id: "1", cursor: "0" });
  const body = zlib.gzipSync(Buffer.from(json, "utf8"));
  const original = Buffer.from(body);
  const out = sign.signPOST({
    path: "/novel/player/video_detail/v1/",
    pairs: [["aid", "8662"]],
    nowMillis: 1700000000123,
    deviceId: "1234567890123456",
    versionName: "7.4.3.32",
    body,
  });
  assert.deepEqual(body, original, "signPOST must not mutate body");
  assert.equal(out.headers["x-ss-stub"], md5Upper(original));
  assert.equal(out.headers["x-ss-stub"], md5Upper(zlib.gzipSync(Buffer.from(json, "utf8"))));
  assert.equal(out.headers["x-ss-stub"].length, 32);
  assert.equal(out.headers["Content-Type"], "application/json; charset=UTF-8");
  const m = /^aid=8662&ts=1700000000&_rticket=(1700000000\d{3})$/.exec(out.query);
  assert.equal(m !== null, true, out.query);
  const ticket = Number(m[1]);
  assert.equal(ticket >= 1700000000123 && ticket <= 1700000000123 + 255, true);
  assert.equal(out.headers["x-ss-req-ticket"], String(ticket));
  assert.equal(out.headers["x-khronos"], "1700000000");
  assert.match(out.headers["x-gorgon"], /^[0-9a-f]{52}$/);
  assert.equal(out.headers["x-medusa"].length > 100, true);
});

test("signPOST hashes only the Buffer view it receives", () => {
  const json = Buffer.from(JSON.stringify({ doc_id: "1" }), "utf8");
  const gz = zlib.gzipSync(json);
  const padded = Buffer.concat([Buffer.from([0xaa, 0xbb]), gz, Buffer.from([0xcc, 0xdd, 0xee])]);
  const view = padded.subarray(2, 2 + gz.length);
  assert.equal(view.length, gz.length);
  const opts = {
    path: "/novel/player/video_detail/v1/",
    pairs: [["aid", "8662"]],
    nowMillis: 1700000000123,
    deviceId: "1234567890123456",
    versionName: "7.4.3.32",
  };
  const fromView = sign.signPOST({ ...opts, body: view });
  const fromCopy = sign.signPOST({ ...opts, body: Buffer.from(gz) });
  const withTrailer = sign.signPOST({ ...opts, body: Buffer.concat([gz, Buffer.from([0])]) });
  assert.equal(fromView.headers["x-ss-stub"], md5Upper(gz));
  assert.equal(fromView.headers["x-ss-stub"], fromCopy.headers["x-ss-stub"]);
  assert.notEqual(fromView.headers["x-ss-stub"], withTrailer.headers["x-ss-stub"]);
  assert.deepEqual(view, gz);
});

test("POST and GET header sets differ only by body headers", () => {
  const body = zlib.gzipSync(Buffer.from("{}", "utf8"));
  const get = sign.signGET(BASE_GET);
  const post = sign.signPOST({ ...BASE_GET, pairs: [["aid", "8662"]], body });
  for (const key of ["x-gorgon", "x-helios", "x-medusa", "x-khronos"]) {
    assert.equal(typeof get.headers[key], "string", key);
    assert.equal(typeof post.headers[key], "string", key);
  }
  assert.equal("x-ss-stub" in get.headers, false);
  assert.equal("Content-Type" in get.headers, false);
  assert.equal(post.headers["x-ss-stub"], md5Upper(body));
  assert.equal(post.headers["Content-Type"], "application/json; charset=UTF-8");
  assert.deepEqual(BASE_PAIRS, JSON.parse(JSON.stringify(BASE_PAIRS)));
});

test("invalid inputs are rejected loudly", () => {
  assert.throws(() => sign.signGET(null), TypeError);
  assert.throws(() => sign.signPOST(null), TypeError);
  assert.throws(() => sign.signGET({ ...BASE_GET, pairs: "not-pairs" }), TypeError);
  assert.throws(() => sign.signPOST({ ...BASE_GET, pairs: [], body: null }), TypeError);
  assert.throws(() => sign.signGET({ ...BASE_GET, pairs: [["a"]] }), TypeError);
});

test("default environment reports a real device status, not the emulator one", () => {
  const env = internals.defaultMedusaEnv(0);
  assert.equal(env.Status, 369);
  assert.equal(env.Device, null);
  const made = internals.newMedusaV5Input("device_id=1234567890123456", null, 1763460000);
  const rnd = { Message: 0, Key: 0, Packed: 0 };
  const device = internals.medusaV5Message(made.input, "1234567890123456", env, rnd);
  const emulator = internals.defaultMedusaEnv(0);
  emulator.Status = 377;
  const emuMsg = internals.medusaV5Message(made.input, "1234567890123456", emulator, rnd);
  assert.notDeepEqual(device, emuMsg);
  assert.equal(device.includes(Buffer.from([0xa8, 0x01, 0xe2, 0x05])), true, "field 21 = 369 (zigzag)");
});

test("device layout pairs populate the device block", () => {
  const pairs = [["aid", "8662"], ["device_type", "Pixel 7"], ["device_brand", "google"], ["os_version", "14"], ["version_name", "7.4.3.32"]];
  const out = sign.signGET({ ...BASE_GET, pairs });
  assert.equal(out.query.includes("device_type=Pixel%207&device_brand=google&os_version=14&version_name=7.4.3.32&ts=1763460000&_rticket="), true, out.query);
  const gorgon = Buffer.from(out.headers["x-gorgon"], "hex");
  assert.deepEqual([gorgon[0], gorgon[1], gorgon[4], gorgon[5]], [0x84, 0x04, 0x00, 0x00], "device flags");
  assert.equal(out.headers["x-medusa"].length > 100, true);
  const dev = internals.medusaDeviceOf(out.query, "1234567890123456");
  assert.equal(dev.Model, "Pixel 7");
  assert.equal(dev.Brand, "google");
  assert.equal(dev.OSVersion, "14");
  assert.equal(dev.AppVersion, "7.4.3.32");
  for (const key of ["StorageGB", "StorageFreeGB", "MemoryGB", "MemoryFreeGB"]) {
    assert.equal(typeof dev[key], "number", key);
    assert.equal(Number.isFinite(dev[key]) && dev[key] > 0, true, key);
  }
  assert.equal(Number.isInteger(dev.InstallMillis), true);
  assert.equal(dev.InstallMillis < 1795440816000, true);
});

test("SM3 known-answer vectors", () => {
  assert.equal(internals.sm3Sum(Buffer.from("abc", "utf8")).toString("hex"), "66c7f0f462eeedd9d1f2d46bdc10e4e24167c4875cf2f7a2297da02b8f4ba8e0");
  assert.equal(internals.sm3Sum(Buffer.alloc(0)).toString("hex"), "1ab21d8355cfa17f8e61194831e81a8f22bec8c728fefb747ed035eb5082aa2b");
});

test("x-gorgon and x-helios match SDK v5 vectors", () => {
  assert.equal(HEADERS_VECTORS.length >= 8, true);
  for (const row of HEADERS_VECTORS) {
    const [url, bodyHex, tsText, wantGorgon, wantHelios] = row;
    const body = bodyHex === "-" ? null : Buffer.from(bodyHex, "hex");
    const query = url.slice(url.indexOf("?") + 1);
    const ts = Number(tsText) >>> 0;
    const g = Buffer.from(wantGorgon, "hex");
    const random = (g[2] | (g[3] << 8)) >>> 0;
    assert.equal(internals.xGorgon(query, body, body !== null, ts, random), wantGorgon);
    const h = Buffer.from(wantHelios, "base64");
    assert.equal(internals.heliosV5(ts, h.readUInt32LE(0)), wantHelios);
  }
});

test("x-medusa matches SDK v5 vectors with pinned environment and random", () => {
  assert.equal(MEDUSA_VECTORS.length >= 8, true);
  for (const row of MEDUSA_VECTORS) {
    const [url, bodyHex, tsText, deviceId, envJSON, rndJSON, want] = row;
    const body = bodyHex === "-" ? null : Buffer.from(bodyHex, "hex");
    const query = url.slice(url.indexOf("?") + 1);
    const ts = Number(tsText) >>> 0;
    const env = JSON.parse(envJSON);
    env.Status = 377; // the SDK vectors were produced by the emulator
    const rnd = JSON.parse(rndJSON);
    const made = internals.newMedusaV5Input(query, body, ts);
    assert.equal(made.ok, true, "vector selects a supported field-13 variant");
    assert.equal(internals.assembleMedusaV5(made.input, deviceId, env, rnd), want);
  }
});

test("field-13 heads (variants 5/12) and tails match SDK vectors", () => {
  assert.equal(F13_VECTORS.length >= 80, true);
  const seen = new Set();
  let heads = 0;
  for (const line of F13_VECTORS) {
    const parts = line.split(":");
    const raw = Buffer.from(parts[0], "hex");
    const variant = Number(parts[1]);
    const want = Buffer.from(parts[2], "hex");
    assert.equal(raw.length, 52);
    assert.equal(want.length, 20);
    seen.add(variant);
    const querySM3 = raw.subarray(0, 32);
    const bodyMD5 = raw.subarray(32, 48);
    const head = want.subarray(0, 16);
    const ts = raw.readUInt32LE(48);
    assert.equal(internals.f13V5Tail(head).toString("hex"), parts[2].slice(32));
    if (variant === 5) {
      assert.equal(internals.f13V5HeadMD5(querySM3, bodyMD5, ts).toString("hex"), parts[2].slice(0, 32));
      heads++;
    } else if (variant === 12) {
      assert.equal(internals.f13V5HeadSHA(querySM3, bodyMD5, ts).toString("hex"), parts[2].slice(0, 32));
      heads++;
    }
  }
  assert.equal(seen.size, 16);
  assert.equal(heads >= 30, true);
});

test("f13V5 accepts only supported variants across a timestamp sweep", () => {
  const q = Buffer.alloc(32, 0x11);
  const b = Buffer.alloc(16, 0x22);
  let okCount = 0;
  for (let ts = 1763460000; ts < 1763460100; ts++) {
    const variant = internals.f13V5Variant(q, b, ts);
    const made = internals.f13V5(q, b, ts);
    assert.equal(made.variant, variant);
    assert.equal(made.ok, internals.f13V5Supported(variant));
    assert.equal(made.ok, variant === 5 || variant === 12);
    if (made.ok) {
      assert.equal(made.digest.length, 20);
      okCount++;
    } else {
      assert.equal(made.digest.length, 20);
      assert.equal(made.digest.every((x) => x === 0), true);
    }
  }
  assert.equal(okCount > 0, true);
});

let failed = 0;
for (const item of tests) {
  try {
    item.fn();
    console.log("ok - " + item.name);
  } catch (err) {
    failed++;
    console.error("not ok - " + item.name);
    console.error(err && err.stack ? err.stack : err);
  }
}
console.log(String(tests.length - failed) + "/" + String(tests.length) + " tests passed");
if (failed > 0) process.exitCode = 1;
