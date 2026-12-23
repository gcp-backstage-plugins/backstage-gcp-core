export interface Config {
  /** gcp-core: shared foundation of the GCP plugin suite for Backstage (every key: templates/app-config.example.yaml). */
  gcpCore?: {
    /** Default true: external writes are skipped, logged and audited as shadow_skip. */
    shadowMode?: boolean;
    /** Project billed for API quota (x-goog-user-project). */
    quotaProject?: string;
    /** Only these project ids are in scope (empty = no restriction by id). */
    scopeProjects?: string[];
    /** Only projects under these folders (`123` or `folders/123`) are in scope. */
    scopeFolders?: string[];
    clients?: {
      /** `google` (ADC) or `simulated` (default). */
      mode?: 'google' | 'simulated';
      bigQuery?: {
        /** Default `maximumBytesBilled` of every query that sets none (decimal bytes, e.g. "100000000000"). */
        maximumBytesBilled?: string;
      };
    };
    /** Project inventory (Resource Manager v3 in `google` mode, the simulated fixture otherwise). */
    inventory?: {
      /** `projects.search` query; default `state:ACTIVE`. */
      projectQuery?: string;
      /** Project label read as the environment; default `env`. */
      environmentLabel?: string;
      /** Default 900. */
      cacheTtlSeconds?: number;
    };
    accessResolver?: {
      mode?: 'gcp-iam' | 'cloud-identity-group' | 'backstage-catalog' | 'composite' | 'simulated';
      /** Members of the composite mode. */
      compositeOf?: Array<'gcp-iam' | 'cloud-identity-group' | 'backstage-catalog' | 'simulated'>;
      /** Default 300; 0 disables the cache. */
      cacheTtlSeconds?: number;
      /**
       * Default false: only Cloud Identity proves Google group membership. True also accepts the e-mails of the
       * user's catalog Group entities (`spec.profile.email`): set it only when nobody but your org sync can create or
       * edit Group entities, for example with `expandGroups: false`.
       */
      trustCatalogGroups?: boolean;
      gcpIam?: {
        /** Scope searched with Cloud Asset Inventory: `organizations/<n>` or `folders/<n>`. */
        searchScope?: string;
        readRoles?: string[];
        configureRoles?: string[];
        platformAdminGroups?: string[];
        /** Expand the user's groups transitively through Cloud Identity (default true). */
        expandGroups?: boolean;
      };
      groupPattern?: {
        /** Default true; false switches the naming patterns off (explicit `mappings` still apply). */
        enabled?: boolean;
        /** e.g. `gcp-{project}-admins@example.com`. */
        configurePattern?: string;
        readPattern?: string;
        /** Explicit grants: a group gets a level on projects and on every project under folders. */
        mappings?: Array<{
          group: string;
          level: 'read' | 'configure' | 'admin';
          projects?: string[];
          folders?: string[];
        }>;
        /** Read the user's groups transitively from Cloud Identity (default true). */
        expandGroups?: boolean;
      };
      catalog?: {
        /** Default `gcp.cloud.google.com/project-id`. */
        annotation?: string;
        /**
         * Entity kinds read; default `['Resource']`. Whoever can register an entity of these kinds can claim a project:
         * keep them to kinds only trusted locations provide. Ids absent from the inventory are ignored.
         */
        kinds?: string[];
        /** Level granted to the owner of the entity; default `read` (`configure` or `admin` only when set here). */
        ownerLevel?: 'read' | 'configure' | 'admin';
        /** Level of everyone else on annotated projects; default `none`. */
        othersLevel?: 'none' | 'read';
      };
      simulated?: {
        adminPrincipals?: string[];
        everyoneReads?: boolean;
      };
    };
    /**
     * Tracker keys and autolink prefixes (`PROJ`, `TICKET-`: a letter, then letters, digits, `_`, `-`; at most 32
     * characters) whose references are broken inside the project ids and e-mails gcp-core writes into tickets and change
     * requests: a zero-width space before the digits after each prefix standing as a word (not right after a letter or
     * digit: `PROJ` breaks `my-proj-12`, not `myproj-12`), any case. Default `[]`: only what GitHub and GitLab read
     * without configuration (`gh-12`, `gl-12` as a word, sigils); a project id such as `name-123456` stays intact.
     * `*`: every digit run after a hyphen (a project id such as `name-123456` is then no longer copied or searched byte
     * for byte).
     */
    referencePrefixes?: string[];
    itsm?: {
      mode?: 'jira-dc' | 'jira-cloud' | 'gitlab-issue' | 'github-issue' | 'webhook' | 'log' | 'simulated';
      jira?: {
        baseUrl?: string;
        projectKey?: string;
        issueType?: string;
        /** `bearer` (personal access token, Data Center) or `basic` (e-mail + API token, Cloud). */
        authType?: 'bearer' | 'basic';
        email?: string;
        /** @visibility secret */
        token?: string;
        labels?: string[];
        /** Optional workflow transition id applied right after creation; a failure leaves the ticket and a warning. */
        transitionId?: string;
      };
      gitlab?: {
        baseUrl?: string;
        project?: string;
        /** @visibility secret */
        token?: string;
        labels?: string[];
      };
      github?: {
        apiBaseUrl?: string;
        repository?: string;
        /** @visibility secret */
        token?: string;
        labels?: string[];
      };
      webhook?: {
        url?: string;
        /** HMAC-SHA256 key: the request carries `X-Gcp-Core-Timestamp` and `X-Gcp-Core-Signature: sha256=<hex of "<timestamp>.<body>">`. @visibility secret */
        secret?: string;
      };
    };
    gitops?: {
      provider?: 'gitlab' | 'github' | 'simulated';
      /** GitLab: instance URL (required). GitHub: REST API base URL (default the public API; GHES `https://<host>/api/v3`). */
      baseUrl?: string;
      /** @visibility secret */
      token?: string;
      defaultBranch?: string;
      autoMerge?: {
        /**
         * Environments where a plugin may ask the forge to merge its change request. Default: none. Where the forge
         * has no rule that holds it, the change merges without any human review.
         */
        environments?: string[];
      };
    };
    directory?: {
      mode?: 'catalog' | 'http' | 'google-workspace' | 'ldap' | 'simulated';
      /** LDAP (RFC 4511), always over TLS with a verified certificate. */
      ldap?: {
        /** `ldaps://host[:port]`, or `ldap://host[:port]` with `startTls`. A plain connection is refused at start. */
        url?: string;
        startTls?: boolean;
        /** PEM certificates of a private CA (`$file:` include); default: the system trust store. */
        ca?: string;
        /** DN of a read-only account. */
        bindDn?: string;
        /** @visibility secret */
        bindPassword?: string;
        baseDn?: string;
        /** RFC 4515 filter with `{email}` (escaped); default `(mail={email})`. */
        filter?: string;
        /** Where departed accounts are moved; must not be `baseDn` nor contain it. */
        departed?: { baseDn: string; filter?: string };
        /**
         * Attribute names. Without `active`, every entry of `baseDn` is active; `activeValues` and `inactiveValues`
         * as in `http.fields`, with `TRUE` and `FALSE` in the defaults. A multi-valued or binary value is left out.
         */
        fields?: {
          /** Default `displayName`. */
          displayName?: string;
          /** Attribute holding the manager's e-mail address; a DN is ignored. */
          managerEmail?: string;
          active?: string;
          activeValues?: string[];
          inactiveValues?: string[];
          attributes?: { [name: string]: string };
        };
        /** Deadline of one lookup, default 10000. */
        timeoutMs?: number;
        /** Default 5000. */
        connectTimeoutMs?: number;
      };
      /**
       * Admin SDK Directory API, read only, with Application Default Credentials (no key): the service account holds a
       * Google Workspace admin role with Users Read (docs/iam-permissions.md).
       */
      googleWorkspace?: {
        /** Customer id of the account (Admin console, Account settings). Required. */
        customerId?: string;
        /** Every domain and domain alias of the account; an address elsewhere is an error, never "not found". Required. */
        domains?: string[];
        /**
         * When the runtime's own token cannot carry the directory scope: the service account (holding the admin role)
         * whose token is minted by IAM Credentials `generateAccessToken`.
         */
        serviceAccount?: string;
        /** What an archived, not suspended, user is. Default `unknown`, which makes nobody a leaver. */
        archivedAs?: 'inactive' | 'active' | 'unknown';
        /**
         * Dotted paths in the `User` resource; on a list, `primary` picks the primary entry. Defaults: `displayName`
         * `name.fullName`, `managerEmail` the `relations` entry of type `manager`.
         */
        fields?: {
          displayName?: string;
          managerEmail?: string;
          /** e.g. `costCenter: organizations.primary.costCenter`, `code: customSchemas.<schema>.<field>`. */
          attributes?: { [name: string]: string };
        };
      };
      http?: {
        url?: string;
        authType?: 'bearer' | 'header' | 'oauth2-client-credentials';
        headerName?: string;
        /** @visibility secret */
        token?: string;
        tokenUrl?: string;
        clientId?: string;
        /** @visibility secret */
        clientSecret?: string;
        scope?: string;
        /**
         * Dotted paths in the response. `active` is compared with `activeValues` (default `true`, `active`,
         * `ACTIVE`, `1`), then `inactiveValues` (default `false`, `inactive`, `INACTIVE`, `0`); a value in neither
         * list, or a missing value, is `unknown`, never inactive. The account field is `activity`.
         */
        fields?: {
          active?: string;
          activeValues?: string[];
          inactiveValues?: string[];
          displayName?: string;
          managerEmail?: string;
          attributes?: { [name: string]: string };
        };
        /** Second call when the response carries a manager id rather than an e-mail. */
        managerLookup?: {
          idField: string;
          /** URL template with `{id}`. */
          url: string;
          emailField: string;
        };
      };
    };
    notifications?: {
      /**
       * `backstage-notifications` (like the `catalog` directory) trusts catalog `User` entities: whoever can register
       * one with someone's e-mail receives that person's notifications; restrict `User` to your organization sync.
       */
      mode?: 'smtp' | 'log' | 'backstage-notifications' | 'simulated';
      /**
       * `smtp`: gcp-core builds a nodemailer transport from these keys (decision #29), unless `overrides.smtpTransport`
       * is passed. https://nodemailer.com/smtp/
       */
      smtp?: {
        /** SMTP server (required in `smtp` mode without an injected transport). */
        host?: string;
        /** Default 587, or 465 when `secure` is true. */
        port?: number;
        /** true: implicit TLS; false (default): STARTTLS. */
        secure?: boolean;
        /** STARTTLS required when `secure` is false (default true); set false only for a plain internal relay. */
        requireTls?: boolean;
        /** Sender address (required in `smtp` mode). */
        from?: string;
        username?: string;
        /** @visibility secret */
        password?: string;
      };
    };
  };
}
