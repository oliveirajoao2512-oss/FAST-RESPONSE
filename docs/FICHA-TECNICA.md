# Ficha Técnica de Processo

Pedido do João (09/12/2026): os técnicos de processo atualizam as fichas técnicas pelo Fast Response, sem acesso
ao Data Zero; o sistema gera o Excel **no modelo da empresa** (SGI / IATF 16949 / CQI-23) e avisa quem sobe no SGI.

## Como funciona

1. **Fichas técnicas** (menu) → **Nova ficha** → escolher a máquina. A ficha abre no modelo daquela máquina,
   desenhada como no Excel (mesmas células, cores e bordas). Os campos amarelos são preenchidos; as tolerâncias
   (−)/(+) são as fórmulas do próprio modelo e calculam na hora.
2. **Importar planilha**: traz os valores de uma ficha já preenchida (.xlsx do mesmo modelo), para migrar as fichas
   do Data Zero. Nada é salvo até clicar em Salvar.
3. **Salvar** pede "o que mudou e por quê" e cria uma **revisão** (00, 01, 02…). Revisões não se alteram nem se apagam
   (trava no banco). A tela mostra o que mudou e marca em vermelho o parâmetro que saiu da faixa de tolerância da
   revisão anterior.
4. Quem está em Configurações → Fichas técnicas → "Pessoas avisadas" recebe o aviso (sino, celular, e-mail se ligado)
   com o link da ficha; baixa o **Excel** e marca a revisão como **enviada ao SGI**.

## O Excel gerado

É o arquivo do modelo, byte a byte, com só os valores trocados:
- logo, formatação, células mescladas, formas, configuração de impressão e todas as abas ficam iguais;
- o cabeçalho "Máquina - N", a data e o número da revisão são preenchidos pelo sistema;
- a aba **Revisão** recebe o histórico da ficha (revisão, data, descrição, responsável);
- os **check-lists** (que puxam a ficha por fórmula) saem recalculados; o Excel recalcula tudo ao abrir;
- a foto de exemplo do modelo sai; a foto do produto da ficha (botão "Foto do produto") entra no quadro
  "Imagem do Produto", sem distorcer.

O arquivo é gerado na hora do download a partir da versão do modelo usada na revisão + os valores salvos, então a
mesma revisão sempre dá o mesmo arquivo.

## Modelos

Ficam no banco (`ficha_models`, `ficha_model_versions`), com as máquinas de cada um. Os 5 modelos enviados pelo João
vêm em `server/src/fichas-modelos/` e são carregados na primeira abertura da tela:

| Modelo | Máquinas |
|---|---|
| Sopradoras 14, 15, 16 e 23 | 14, 15, 16, 23 |
| Sopradora 17 | 17 |
| Sopradora 18 | 18 |
| Sopradoras 2, 3, 8, 10, 12, 20 e 22 | 2, 3, 8, 10, 12, 20, 22 |
| Injetora 120T | 120T |

O administrador, em **Modelos**, muda nome e máquinas, envia uma nova versão do arquivo (as revisões antigas continuam
na versão em que foram feitas) ou cria um modelo novo. Em **Ajustar campos** clica nas células para torná-las campo ou
fixas, caso a detecção automática tenha errado.

### Como os campos são encontrados (decisão técnica)

Lido da aba da ficha (a primeira que começa com "FT"):
- **nominais**: células lidas pelas fórmulas de tolerância da própria aba (o (−) e o (+) ao lado viram os limites);
- **cabeçalho** (acima de "PARÂMETROS DE PROCESSO"): o que vem depois de cada rótulo ("PART NUMBER:", "CLIENTE:"…),
  e as marcações "( X )";
- **outros números** das linhas de parâmetro (posição do gráfico etc.) e marcações "X" da área de parâmetros;
- números de ITEM, títulos e textos fixos ficam como no modelo.

## Acesso

- Em desenvolvimento: só o administrador (e as pessoas avisadas) veem. `fichas.released` em Configurações libera para
  técnicos de processo, área de Processos e Plant Manager.
- Marcar "enviada ao SGI": administrador e as pessoas avisadas.

## Observação sobre os modelos recebidos

Nos modelos da 18 (Check List1 e Check List2) e das 2, 3, 8… (Check List … PRE-FECH.) várias células dos check-lists
estão com `#REF!` (referência quebrada no próprio modelo). O sistema mantém como está; vale corrigir no modelo e enviar
a nova versão pela tela de Modelos.

## Ajustes de 09/12/2026 (pedido do João)

1. **PN puxa nome e cliente**: ao digitar o PART NUMBER, NOME DA PEÇA e CLIENTE vêm de uma ficha anterior do mesmo PN
   ou do cadastro de PNs (Gestão → Cadastros). Só preenche campo vazio (ou o que ele mesmo preencheu antes).
   `GET /api/fichas/pn-info?pn=`.
2. **Ciclo e peso padrão** em todas as fichas: CICLO = "Cfm.Planejamento da Produção", PESO = "Conforme AutoControle"
   (texto usado pela empresa). Fichas novas já abrem assim; as antigas recebem ao salvar a próxima revisão.
3. **Gráfico dos pontos** (botão Gráfico): posição (PONTO/PNT) × nominal % de cada tabela GRÁFICO, com a faixa de
   tolerância. Só na tela; o Excel do SGI continua idêntico ao modelo. Detecção em `chartLines` (shared/fichas.ts).
4. **CQI-23** (migration 039, tabela `ficha_cqi`):
   - itens = linhas do Check List do modelo cujo NOM lê um nominal da ficha (mais os parâmetros críticos/sombreados);
     check list com muitos `#REF!` (modelo 18) é ignorado e valem os críticos;
   - o processista digita o valor lido na máquina, temperatura da fábrica, P (produção) ou L (liberação); data, turno
     e técnico são automáticos; nominal/mín./máx. vêm da revisão atual da ficha; fora da tolerância avisa quem acompanha
     as fichas;
   - **pendente** quando: setup finalizado na máquina depois do último CQI (liberação), OS com máquina parada de 4 h
     ou mais encerrada depois do último CQI, ou nenhum CQI no turno atual.
5. **Em máquina hoje** (aba padrão do processista): máquinas × PNs do dia (plano do PCP, o que roda na hora, setups e
   produção lançada), com a ficha e o status do CQI. Abrir a ficha mostra "Preencher CQI" e "Atualizar ficha" (salvar
   pede o motivo). Máquina da planta → ficha: 17A/17B usam a ficha da 17, "INJETORA 120 T" a da 120T.
6. **Banco de fichas** (outra aba): cliente → PN → máquina. Ao abrir, a aba "CQI preenchidos" lista os CQIs com filtro
   por data.
7. **Setup**: ao finalizar a troca (e pelo botão "Ver ficha técnica" no cartão) aparece a ficha da máquina e do PN, só
   leitura, para o setupista passar os parâmetros. Vale para o setup depois que as fichas forem liberadas
   (`fichas.released`).
