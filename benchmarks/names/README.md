# Resolução de nomes de medicamentos no Brasil

Em 28 de novembro de 2026, o Farmácias BR comparou seu resolvedor local com o OpenAI Decisions (`gpt-6-luna`) e o Jev (`jev-1.14.0`). A tarefa era sugerir um nome documentado para a pessoa confirmar ou pedir esclarecimento. Selecionar uma marca ou substância diferente contou como erro, mesmo quando as duas estavam relacionadas.

| Resultado em 264 decisões por resolvedor | Local | OpenAI Decisions | Jev |
|---|---:|---:|---:|
| Sugeriu o nome correto | 152 | 148 | 172 |
| Pediu esclarecimento quando necessário | 88 | 88 | 80 |
| Sugeriu um nome indevido | 4 | 4 | 12 |
| Pediu esclarecimento apesar de o nome correto estar entre os candidatos | 20 | 24 | 0 |
| Latência mediana / p95 | 2,1 / 3,8 ms | 295 / 362 ms | 194 / 234 ms |
| Custo estimado em US$ por mil chamadas à API | — | 0,02311 | 0,01930 |

**Decisão.** Manter a identificação local em produção. O Jev recuperou as oito grafias difíceis quando recebeu uma lista contendo a identidade correta, mas escolheu prednisolona quando a pessoa pediu prednisona e a lista omitia prednisona. O Decisions pediu esclarecimento nesse caso. Em duas rodadas, porém, sugeriu morfina para “Dimorf em gotas” quando a lista omitia a marca. Nenhum dos dois resultados justifica aceitar uma substituição de identidade. A economia observada do Jev foi de cerca de US$ 0,00381 por mil chamadas.

**Onde o sistema perde nomes.** Em cinco das oito grafias difíceis, a recuperação de candidatos em produção devolveu uma lista vazia. O nome correto estava disponível em 31 de 36 cenários de identidade definida que usavam a recuperação real. Um serviço limitado aos nomes documentados só pode ajudar se o nome estiver nessa lista. Para “dexa”, a seleção local também sugeriu um único ingrediente em um caso rotulado como ambíguo. A prioridade é melhorar a recuperação e permitir que a pessoa escolha entre alternativas plausíveis. A verificação de forma, dose, liberação, embalagem e oferta continua necessária após a confirmação do nome.

O [teste de seleção de apresentações](../../scripts/name-resolution/README.md) mede outra etapa. Com títulos reais das três redes, houve uma troca indevida de apresentação pelo Jev em 32 decisões. A seleção do nome e a verificação da apresentação precisam de testes próprios.

## Decisão com a mesma lista de candidatos

Em 29 de novembro repetimos a seleção local com as regras empacotadas no Farmácias BR 0.5.83. Na medição de 28 de novembro o resolvedor local consultou o catálogo completo e sua escolha só foi aceita se estivesse na lista. No novo teste ele recebe, em cada rodada, os nomes na mesma ordem e as mesmas indicações de fonte que as APIs receberam. Pode usar o dicionário de DCBs e traduções empacotado. Pode escolher um nome apresentado ou pedir esclarecimento. As respostas das APIs vêm da medição gravada de 28 de novembro. Os cenários já eram conhecidos durante o desenvolvimento.

| Estratégia sobre as listas congeladas | Nome correto | Esclarecimento esperado | Nome errado | Deixou de sugerir o nome disponível | Consultas externas |
|---|---:|---:|---:|---:|---:|
| Seleção local da 0.5.83 | 168 | 88 | 4 | 4 | 0 |
| OpenAI Decisions em toda lista com candidatos | 148 | 88 | 4 | 24 | 236 |
| Jev em toda lista com candidatos | 172 | 80 | 12 | 0 | 236 |
| Local, com Decisions quando pedir esclarecimento e houver candidatos | 168 | 84 | 8 | 4 | 64 |
| Local, com Jev na mesma condição | 172 | 80 | 12 | 0 | 64 |

São 66 cenários repetidos quatro vezes. O erro local ocorreu nas quatro repetições de “dexa”, com duas alternativas documentadas. O Jev usado como segunda opinião acertou “zoupidenn” nas quatro repetições e introduziu oito escolhas indevidas entre “predniso” e “prednisona”. O Decisions, na mesma função, introduziu quatro escolhas indevidas e não recuperou nenhum nome adicional. Mantemos o pedido de esclarecimento ao usuário. Os resultados medem seleção de nome em uma lista congelada. A recuperação do nome pelo catálogo em uso tem medição própria na seção seguinte.

O comando abaixo reproduz as cinco estratégias a partir das respostas gravadas, sem chaves nem chamadas externas. A latência local dessa repetição mede a seleção com a lista já disponível. As latências e os custos externos são os da medição de 28 de novembro.

```sh
node benchmarks/names/report.mjs benchmarks/names/2026-11-28.json.gz --replay-local
```

## Nova medição do resolvedor local

Em uma nova captura dos 66 cenários originais, as versões 0.5.44 e 0.5.45 recuperaram o nome esperado nas 36 buscas com identidade definida e candidatos vindos do catálogo. Na captura inicial foram 31 de 36. As versões novas também oferecem várias opções para “dexa”. Esses exemplos já eram conhecidos durante o desenvolvimento.

Acrescentamos [26 consultas com rótulos fixados antes do teste](additional-cases.json), incluindo grafias novas e controles de ambiguidade. Vinte tinham um nome esperado. Nas seis restantes, esperávamos alternativas ou um pedido de esclarecimento.

| Resultado nos mesmos 26 casos | 0.5.44 | 0.5.45 |
|---|---:|---:|
| Nome esperado presente na lista inicial | 17/20 | 19/20 |
| Sugeriu o nome esperado | 17 | 19 |
| Pediu esclarecimento nos seis controles | 6 | 6 |
| Deixou de sugerir um nome esperado | 2 | 1 |
| Sugeriu outro princípio ativo | 1 | 0 |

A versão 0.5.44 sugeria citalopram para “escitlaopram”. O catálogo da Drogasil registrava oxalato de escitalopram, e o índice não associava a grafia simples àquele registro. A correção preserva os filtros independentes de escitalopram e citalopram e também encontra rosuvastatina cálcica para “rosuvastatnia”. Para “kefaleksinna”, com cefalexina como rótulo, o resolvedor continuou sem sugestão. As 26 consultas serviram para descobrir a falha e depois verificar a correção no mesmo conjunto. As medições externas da tabela anterior pertencem à rodada original.

As capturas em `replays/` contêm as sugestões e suas fontes. Estes comandos conferem os totais sem consultar serviços externos.

```sh
node benchmarks/names/local-report.mjs benchmarks/names/additional-cases.json benchmarks/names/replays/0.5.45-additional.json.gz
node benchmarks/names/local-report.mjs benchmarks/names/cases.json benchmarks/names/replays/0.5.45-original.json.gz
```

Uma nova captura usa o catálogo do dia e deve ter seu próprio nome de arquivo.

```sh
node benchmarks/names/capture.mjs --cases benchmarks/names/additional-cases.json --out /tmp/farmacias-nomes-novos.json
```

## Como o teste foi feito

- Fixamos 66 cenários com 55 consultas sintéticas distintas. Há nomes exatos, prefixos, traduções, transposições, erros fortes de grafia, nomes parecidos e inventados. Alguns termos reaparecem com outra lista para isolar o efeito da recuperação.
- Os cenários comuns usam até sete candidatos do resolvedor atual. Nos cenários controlados, a lista inclui concorrentes plausíveis, omite a identidade pedida ou devolve deliberadamente um nome difícil de recuperar. Todos os nomes candidatos têm evidência na DCB ou no catálogo da Drogasil. O arquivo `cases.json` contém os rótulos definidos antes das chamadas. Os provedores recebem apenas o texto sintético, os candidatos com sua fonte e a opção de pedir esclarecimento.
- Rodamos duas ordens de candidatos, duas vezes cada, nas duas APIs em paralelo. Em cada serviço houve 236 chamadas, sete listas vazias por rodada resolvidas localmente e zero falhas de transporte ou resposta. As repetições servem para medir estabilidade. Não são 264 casos independentes. Cada serviço repetiu suas respostas com a mesma ordem. Ao alternar a ordem, o Decisions mudou de resposta em seis cenários. O Jev manteve suas escolhas.
- O resultado local vem das funções de produção com o índice já carregado. Nas listas controladas, uma sugestão fora da lista conta como pedido de esclarecimento. As latências externas incluem a viagem de rede a partir do Mac de teste. Latência no Jetson, desempenho clínico e taxa de erro no tráfego dos usuários não foram medidos neste estudo.
- Calculamos os custos com os contadores devolvidos: **54.540** tokens de entrada no Decisions e **108.432** no Jev. Nenhuma chamada reportou leitura ou gravação de cache. Aos preços publicados, as rodadas custaram respectivamente **US$ 0,005454** e **US$ 0,004554**, antes de qualquer crédito ou ajuste de fatura. O teste inicial de conectividade está fora desses totais. [Preços do Decisions](https://developers.openai.com/api/docs/guides/decisions#pricing-and-availability) · [Preços do Jev](https://help.typesafe.ai/articles/5187202169-how-much-does-jev-cost)

## Reprodução

Recalcule todas as métricas, os casos com erros e as contagens por categoria sem chamar APIs:

```sh
node benchmarks/names/report.mjs benchmarks/names/2026-11-28.json.gz
```

Para repetir as chamadas, forneça `OPENAI_API_KEY` e `JEV_API_KEY` no ambiente e informe um novo arquivo de resultados. Cada provedor recebe apenas a própria credencial. A rodada usa o catálogo congelado em `catalog.json`. Para coletar novamente os candidatos e medir a latência local com o catálogo do dia, execute `node benchmarks/names/capture.mjs` em uma cópia separada antes da rodada. A lista de candidatos pode mudar entre datas.

```sh
node benchmarks/names/run.mjs /tmp/farmacias-decisions-new.json
node benchmarks/names/report.mjs /tmp/farmacias-decisions-new.json
```

A resposta aceita somente uma opção enviada na pergunta. Uma falha do provedor, recusa ou resposta inválida fica separada de um pedido de esclarecimento. O arquivo da medição registra as escolhas e os contadores por cenário. [OpenAI Decisions](https://developers.openai.com/api/docs/guides/decisions) · [Contrato da API do Jev](https://api.typesafe.ai/docs)
