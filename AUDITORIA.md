# Auditoria do FewChat — 17/12/2026

Base: fork `iwprimo/fewchat`, commit `5633d16` (FewChat 2026.12.03). Upstream `jasonc00person/fewchat`, MIT, criado em 24/11/2026, um autor.

**Situação em 17/12/2026:** o item 3 da recomendação foi feito no commit `6512ed7` (Skool, IA, voz e ManyChat removidos; `SKOOL_LINK` virou `LINK`; `@anthropic-ai/sdk` saiu das dependências). Os números de linha abaixo valem para o commit `5633d16`. A1, A2, M1 a M5 e B1, B2 e B4 continuam abertos.

Método: leitura do código (`src/index.ts`, `meta.ts`, `session.ts`, `admin.ts`, `comments.ts`, `flows.ts`, `links.ts`, `contacts.ts`, `schema.sql`, `scripts/setup.mjs`, `templates/`) e buscas no restante. Nada foi instalado ou executado. **Não coberto:** leitura linha a linha das ~11 mil linhas, JavaScript do editor de fluxos, `npm audit`, testes.

Objetivo de uso: DM por palavra-chave em várias contas de Instagram, com gerenciamento centralizado, para uso próprio.

## Pontos fortes

- Assinatura `X-Hub-Signature-256` conferida com HMAC-SHA256 e comparação em tempo constante (`src/meta.ts:250`).
- Idempotência: `INSERT OR IGNORE` por `comment_id` ignora retentativas da Meta (`src/comments.ts:143`).
- Uma DM por pessoa por gatilho (`src/comments.ts:171`).
- Checagem de "segue o perfil" falha fechada: erro vira "não segue", então o link não sai (`src/flows.ts:306`).
- Fila de comentários com teto por hora e espera exponencial (`src/comments.ts:161`, `:209`).
- Escape de HTML com `esc()` nas telas lidas; anexos servidos com CSP `default-src 'none'; sandbox` (`src/attachments.ts:462`).
- OAuth com `state` em cookie de uso único; callbacks de desautorização e exclusão conferem o `signed_request`.
- `postinstall` só gera arquivos locais, sem rede (`scripts/setup.mjs:943`). Duas dependências de produção: `@anthropic-ai/sdk` e `zod`.

## Achados

### Alta

**A1. Uma conta por instalação.** Token único em `settings` (`ig_token`), conta fixa em `IG_HANDLE` (`templates/brand.ts:7`), link único em `SKOOL_LINK`. Nenhuma tabela tem `account_id`. Para várias contas há dois caminhos:
- um Worker e um banco D1 por conta (isolamento total, sem mudar código, mas um painel por conta);
- refatorar para várias contas, o que toca quase todas as tabelas e consultas.

**A2. Nenhuma retenção de dados pessoais.** `comments` guarda username e texto do comentário; `messages` guarda as conversas; `leads` guarda perfil. Não há nenhum `DELETE` nessas tabelas no código. O callback de exclusão de dados (`src/index.ts`, `handleRevoke`) apaga só o token. Para LGPD faltam prazo de retenção e rotina de limpeza.

### Média

**M1. Tokens em texto puro.** `ig_token`, `ig_token_previous` e `page_token` ficam sem cifra na tabela `settings`. O disco da Cloudflare é cifrado, mas quem acessa o D1 (painel ou `wrangler d1 execute`) lê os tokens. Cifrar com AES-GCM usando chave guardada como secret do Worker.

**M2. Login por senha sem limite de tentativas.** `POST /login` e Basic auth em `/admin` não têm limite de tentativas; comparação com `!==` e `===` (`src/index.ts`, rota `/login`; `src/admin.ts:13`). Com senha longa e aleatória o risco é baixo. Corrigir com limite por IP ou desligar a senha e usar só o login do Instagram.

**M3. CSRF com Basic auth.** Os POSTs de `/admin` não têm token CSRF. O cookie de sessão usa `SameSite=Lax`, que protege. Credenciais Basic salvas no navegador, porém, vão junto em POST vindo de outro site. Corrigir conferindo o cabeçalho `Origin` em todo POST de `/admin`.

**M4. Sessão de 90 dias sem revogação.** O cookie é um HMAC da data de expiração (`src/session.ts`). A única forma de derrubar sessões é trocar o `META_APP_SECRET`. Incluir uma versão de sessão em `settings`.

**M5. Cliques forjáveis em `/f/{id}`.** O ID do envio é sequencial (`src/flows.ts:722`). Qualquer pessoa pode registrar toques de outros envios por enumeração, sujando métricas e podendo avançar fluxos que dependem de clique. Trocar por código aleatório, como já é feito em `/l/{code}`.

### Baixa

**B1.** `hub.verify_token` comparado com `===` (`src/index.ts`, `handleMeta`).

**B2.** A primeira DM (private reply) leva botões e quick replies (`src/comments.ts:182`). A página oficial de private replies documenta só `message.text`. Funciona segundo o código, mas pode parar sem aviso.

**B3. Escopo além do necessário.**
- Integração com o Skool, o negócio do autor (`joins`, `roster`, `community`).
- IA que responde sozinha (Anthropic, `AUTOPILOT`, desligada por padrão).
- Transcrição de voz (Workers AI) e ponte com o ManyChat.

São milhares de linhas, crons a cada minuto e custo de API. A IA autônoma precisa continuar desligada: mensagem gerada sem revisão vai contra as regras de copy ético.

**B4. Projeto novo e de um autor só.** Três semanas de vida e commits de release sem histórico detalhado. A manutenção do fork fica com quem o usar.

## Recomendação

1. Usar um Worker por conta, sem refatorar para várias contas agora. Isolamento total entre contas e nenhuma mudança de arquitetura. O painel central pode ser uma página simples com o link e o estado de cada instância.
2. Antes de ligar com contas de terceiros, corrigir no fork: A2, M1, M3, M5 e M2.
3. Desligar ou remover Skool, IA, voz e ManyChat (B3). Feito em `6512ed7`.
4. Sincronizar com o upstream só depois de revisar cada atualização.
