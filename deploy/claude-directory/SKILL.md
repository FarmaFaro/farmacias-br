---
name: consultar-farmacias
description: Pesquise produtos, estoque por filial e opções de retirada nas cinco redes disponíveis no FarmaFaro.
---

Consulte `pharmacy_retailers` para identificar as redes e a evidência disponível. Use `pharmacy_search` para pesquisar um nome nos cinco catálogos, ou selecione uma ou mais redes. Consulte `pharmacy_product` por SKU da própria rede ou por código de barras.

Para disponibilidade, peça a quantidade e o CEP ou as coordenadas. Em `pharmacy_stock`, consulte uma rede com seu SKU. Para várias redes, use `retailer: "all"` e passe em `skus` os SKUs que identificou em cada catálogo. Confirme dose, apresentação e tamanho de embalagem antes de comparar. Quando faltar um código, indique a rede que ficou sem consulta.

Drogasil e Droga Raia podem retornar unidades por filial. Uma oferta de retirada das Farmácias São João confirma a quantidade solicitada naquela cotação. Nas outras redes, siga a evidência indicada pela ferramenta. Apresente a filial, a distância e o prazo quando a rede os fornecer.

Para comparar apresentações, encontrar lojas ou planejar uma cesta na Raia ou na São João, use `pharmacy_chain_lookup` com uma rede por chamada. O planejador conjunto `plan_purchase` atende Drogasil, Pague Menos e Drogaria São Paulo. Informe quais redes entraram em cada comparação.
