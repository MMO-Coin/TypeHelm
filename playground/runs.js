const playground = {
  "version": "0.56.0",
  "published": "0.56.0",
  "demos": {
    "counter": [
      {
        "source": "import { type Init, type Mut, type Pubkey, type Signer,\n  type SystemProgram, type u64, require } from \"typehelm\";\n\nexport interface Counter {\n  owner: Pubkey;\n  count: u64;\n}\n\nexport enum CounterError {\n  WrongOwner = \"Only the owner can increment this counter\",\n}\n\nexport function initialize(owner: Mut\u003cSigner>,\n  state: Init\u003cCounter>, systemProgram: SystemProgram): void {\n  state.create(owner, [\"counter\", owner.key]);\n  state.owner = owner.key;\n  state.count = 0n;\n}\n\nexport function increment(owner: Signer, state: Mut\u003cCounter>): void {\n  require(state.owner === owner.key, CounterError.WrongOwner);\n  state.count += 5n;\n}\n",
        "before": {
          "count": "0"
        },
        "after": {
          "count": "5"
        },
        "idl": {
          "address": "11111111111111111111111111111112",
          "metadata": {
            "name": "counter",
            "version": "0.1.0",
            "spec": "0.1.0",
            "description": "Built with TypeHelm"
          },
          "instructions": [
            {
              "name": "initialize",
              "discriminator": [
                175,
                175,
                109,
                31,
                13,
                152,
                155,
                237
              ],
              "accounts": [
                {
                  "name": "owner",
                  "writable": true,
                  "signer": true
                },
                {
                  "name": "state",
                  "writable": true,
                  "pda": {
                    "seeds": [
                      {
                        "kind": "const",
                        "value": [
                          99,
                          111,
                          117,
                          110,
                          116,
                          101,
                          114
                        ]
                      },
                      {
                        "kind": "account",
                        "path": "owner"
                      }
                    ]
                  }
                },
                {
                  "name": "system_program",
                  "address": "11111111111111111111111111111111"
                }
              ],
              "args": []
            },
            {
              "name": "increment",
              "discriminator": [
                11,
                18,
                104,
                9,
                104,
                174,
                59,
                33
              ],
              "accounts": [
                {
                  "name": "owner",
                  "signer": true
                },
                {
                  "name": "state",
                  "writable": true
                }
              ],
              "args": []
            }
          ],
          "accounts": [
            {
              "name": "Counter",
              "discriminator": [
                255,
                176,
                4,
                245,
                188,
                253,
                124,
                25
              ]
            }
          ],
          "events": [],
          "errors": [
            {
              "code": 6000,
              "name": "WrongOwner",
              "msg": "Only the owner can increment this counter"
            }
          ],
          "types": [
            {
              "name": "Counter",
              "type": {
                "kind": "struct",
                "fields": [
                  {
                    "name": "owner",
                    "type": "pubkey"
                  },
                  {
                    "name": "count",
                    "type": "u64"
                  }
                ]
              }
            }
          ]
        },
        "zip": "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"
      },
      {
        "source": "import { type Init, type Mut, type Pubkey, type Signer,\n  type SystemProgram, type u64, require } from \"typehelm\";\n\nexport interface Counter {\n  owner: Pubkey;\n  count: u64;\n}\n\nexport enum CounterError {\n  WrongOwner = \"Only the owner can increment this counter\",\n}\n\nexport function initialize(owner: Mut\u003cSigner>,\n  state: Init\u003cCounter>, systemProgram: SystemProgram): void {\n  state.create(owner, [\"counter\", owner.key]);\n  state.owner = owner.key;\n  state.count = 0n;\n}\n\nexport function increment(owner: Signer, state: Mut\u003cCounter>): void {\n  require(state.owner === owner.key, CounterError.WrongOwner);\n  state.count += 1n;\n}\n",
        "before": {
          "count": "0"
        },
        "after": {
          "count": "1"
        },
        "idl": {
          "address": "11111111111111111111111111111112",
          "metadata": {
            "name": "counter",
            "version": "0.1.0",
            "spec": "0.1.0",
            "description": "Built with TypeHelm"
          },
          "instructions": [
            {
              "name": "initialize",
              "discriminator": [
                175,
                175,
                109,
                31,
                13,
                152,
                155,
                237
              ],
              "accounts": [
                {
                  "name": "owner",
                  "writable": true,
                  "signer": true
                },
                {
                  "name": "state",
                  "writable": true,
                  "pda": {
                    "seeds": [
                      {
                        "kind": "const",
                        "value": [
                          99,
                          111,
                          117,
                          110,
                          116,
                          101,
                          114
                        ]
                      },
                      {
                        "kind": "account",
                        "path": "owner"
                      }
                    ]
                  }
                },
                {
                  "name": "system_program",
                  "address": "11111111111111111111111111111111"
                }
              ],
              "args": []
            },
            {
              "name": "increment",
              "discriminator": [
                11,
                18,
                104,
                9,
                104,
                174,
                59,
                33
              ],
              "accounts": [
                {
                  "name": "owner",
                  "signer": true
                },
                {
                  "name": "state",
                  "writable": true
                }
              ],
              "args": []
            }
          ],
          "accounts": [
            {
              "name": "Counter",
              "discriminator": [
                255,
                176,
                4,
                245,
                188,
                253,
                124,
                25
              ]
            }
          ],
          "events": [],
          "errors": [
            {
              "code": 6000,
              "name": "WrongOwner",
              "msg": "Only the owner can increment this counter"
            }
          ],
          "types": [
            {
              "name": "Counter",
              "type": {
                "kind": "struct",
                "fields": [
                  {
                    "name": "owner",
                    "type": "pubkey"
                  },
                  {
                    "name": "count",
                    "type": "u64"
                  }
                ]
              }
            }
          ]
        },
        "zip": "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"
      },
      {
        "source": "import { type Init, type Mut, type Pubkey, type Signer,\n  type SystemProgram, type u64, require } from \"typehelm\";\n\nexport interface Counter {\n  owner: Pubkey;\n  count: u64;\n}\n\nexport enum CounterError {\n  WrongOwner = \"Only the owner can increment this counter\",\n}\n\nexport function initialize(owner: Mut\u003cSigner>,\n  state: Init\u003cCounter>, systemProgram: SystemProgram): void {\n  state.create(owner, [\"counter\", owner.key]);\n  state.owner = owner.key;\n  state.count = 0n;\n}\n\nexport function increment(owner: Signer, state: Mut\u003cCounter>): void {\n  require(state.owner === owner.key, CounterError.WrongOwner);\n  state.count += 25n;\n}\n",
        "before": {
          "count": "0"
        },
        "after": {
          "count": "25"
        },
        "idl": {
          "address": "11111111111111111111111111111112",
          "metadata": {
            "name": "counter",
            "version": "0.1.0",
            "spec": "0.1.0",
            "description": "Built with TypeHelm"
          },
          "instructions": [
            {
              "name": "initialize",
              "discriminator": [
                175,
                175,
                109,
                31,
                13,
                152,
                155,
                237
              ],
              "accounts": [
                {
                  "name": "owner",
                  "writable": true,
                  "signer": true
                },
                {
                  "name": "state",
                  "writable": true,
                  "pda": {
                    "seeds": [
                      {
                        "kind": "const",
                        "value": [
                          99,
                          111,
                          117,
                          110,
                          116,
                          101,
                          114
                        ]
                      },
                      {
                        "kind": "account",
                        "path": "owner"
                      }
                    ]
                  }
                },
                {
                  "name": "system_program",
                  "address": "11111111111111111111111111111111"
                }
              ],
              "args": []
            },
            {
              "name": "increment",
              "discriminator": [
                11,
                18,
                104,
                9,
                104,
                174,
                59,
                33
              ],
              "accounts": [
                {
                  "name": "owner",
                  "signer": true
                },
                {
                  "name": "state",
                  "writable": true
                }
              ],
              "args": []
            }
          ],
          "accounts": [
            {
              "name": "Counter",
              "discriminator": [
                255,
                176,
                4,
                245,
                188,
                253,
                124,
                25
              ]
            }
          ],
          "events": [],
          "errors": [
            {
              "code": 6000,
              "name": "WrongOwner",
              "msg": "Only the owner can increment this counter"
            }
          ],
          "types": [
            {
              "name": "Counter",
              "type": {
                "kind": "struct",
                "fields": [
                  {
                    "name": "owner",
                    "type": "pubkey"
                  },
                  {
                    "name": "count",
                    "type": "u64"
                  }
                ]
              }
            }
          ]
        },
        "zip": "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"
      },
      {
        "source": "import { type Init, type Mut, type Pubkey, type Signer,\n  type SystemProgram, type u64, require } from \"typehelm\";\n\nexport interface Counter {\n  owner: Pubkey;\n  count: u64;\n}\n\nexport enum CounterError {\n  WrongOwner = \"Only the owner can increment this counter\",\n}\n\nexport function initialize(owner: Mut\u003cSigner>,\n  state: Init\u003cCounter>, systemProgram: SystemProgram): void {\n  state.create(owner, [\"counter\", owner.key]);\n  state.owner = owner.key;\n  state.count = 0n;\n}\n\nexport function increment(owner: Signer, state: Mut\u003cCounter>): void {\n  require(state.owner === owner.key, CounterError.WrongOwner);\n  state.count += 5;\n}\n",
        "error": "22:3  Operator '+=' cannot be applied to types 'bigint' and '5'.\nhint: integers (u64, u32, i64 …) are bigint in TypeHelm: write 1n, not 1, and take u64, not number"
      }
    ],
    "reward": [
      {
        "source": "import { type Init, type Mut, type Pubkey, type Signer,\n  type SystemProgram, type u64, require } from \"typehelm\";\n\nexport interface Player {\n  owner: Pubkey;\n  xp: u64;\n  claimed: boolean;\n}\n\nexport enum RewardError {\n  WrongOwner = \"Only the player can claim XP\",\n  AlreadyClaimed = \"This player already claimed the reward\",\n}\n\nexport function initialize(owner: Mut\u003cSigner>,\n  state: Init\u003cPlayer>, systemProgram: SystemProgram): void {\n  state.create(owner, [\"reward\", owner.key]);\n  state.owner = owner.key;\n  state.xp = 0n;\n  state.claimed = false;\n}\n\nexport function claim(owner: Signer, state: Mut\u003cPlayer>): void {\n  require(state.owner === owner.key, RewardError.WrongOwner);\n  require(!state.claimed, RewardError.AlreadyClaimed);\n  state.xp += 100n;\n  state.claimed = true;\n}\n",
        "before": {
          "xp": "0",
          "claimed": false
        },
        "after": {
          "xp": "100",
          "claimed": true
        },
        "idl": {
          "address": "11111111111111111111111111111112",
          "metadata": {
            "name": "reward",
            "version": "0.1.0",
            "spec": "0.1.0",
            "description": "Built with TypeHelm"
          },
          "instructions": [
            {
              "name": "initialize",
              "discriminator": [
                175,
                175,
                109,
                31,
                13,
                152,
                155,
                237
              ],
              "accounts": [
                {
                  "name": "owner",
                  "writable": true,
                  "signer": true
                },
                {
                  "name": "state",
                  "writable": true,
                  "pda": {
                    "seeds": [
                      {
                        "kind": "const",
                        "value": [
                          114,
                          101,
                          119,
                          97,
                          114,
                          100
                        ]
                      },
                      {
                        "kind": "account",
                        "path": "owner"
                      }
                    ]
                  }
                },
                {
                  "name": "system_program",
                  "address": "11111111111111111111111111111111"
                }
              ],
              "args": []
            },
            {
              "name": "claim",
              "discriminator": [
                62,
                198,
                214,
                193,
                213,
                159,
                108,
                210
              ],
              "accounts": [
                {
                  "name": "owner",
                  "signer": true
                },
                {
                  "name": "state",
                  "writable": true
                }
              ],
              "args": []
            }
          ],
          "accounts": [
            {
              "name": "Player",
              "discriminator": [
                205,
                222,
                112,
                7,
                165,
                155,
                206,
                218
              ]
            }
          ],
          "events": [],
          "errors": [
            {
              "code": 6000,
              "name": "WrongOwner",
              "msg": "Only the player can claim XP"
            },
            {
              "code": 6001,
              "name": "AlreadyClaimed",
              "msg": "This player already claimed the reward"
            }
          ],
          "types": [
            {
              "name": "Player",
              "type": {
                "kind": "struct",
                "fields": [
                  {
                    "name": "owner",
                    "type": "pubkey"
                  },
                  {
                    "name": "xp",
                    "type": "u64"
                  },
                  {
                    "name": "claimed",
                    "type": "bool"
                  }
                ]
              }
            }
          ]
        },
        "zip": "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"
      },
      {
        "source": "import { type Init, type Mut, type Pubkey, type Signer,\n  type SystemProgram, type u64, require } from \"typehelm\";\n\nexport interface Player {\n  owner: Pubkey;\n  xp: u64;\n  claimed: boolean;\n}\n\nexport enum RewardError {\n  WrongOwner = \"Only the player can claim XP\",\n  AlreadyClaimed = \"This player already claimed the reward\",\n}\n\nexport function initialize(owner: Mut\u003cSigner>,\n  state: Init\u003cPlayer>, systemProgram: SystemProgram): void {\n  state.create(owner, [\"reward\", owner.key]);\n  state.owner = owner.key;\n  state.xp = 0n;\n  state.claimed = false;\n}\n\nexport function claim(owner: Signer, state: Mut\u003cPlayer>): void {\n  require(state.owner === owner.key, RewardError.WrongOwner);\n  require(!state.claimed, RewardError.AlreadyClaimed);\n  state.xp += 50n;\n  state.claimed = true;\n}\n",
        "before": {
          "xp": "0",
          "claimed": false
        },
        "after": {
          "xp": "50",
          "claimed": true
        },
        "idl": {
          "address": "11111111111111111111111111111112",
          "metadata": {
            "name": "reward",
            "version": "0.1.0",
            "spec": "0.1.0",
            "description": "Built with TypeHelm"
          },
          "instructions": [
            {
              "name": "initialize",
              "discriminator": [
                175,
                175,
                109,
                31,
                13,
                152,
                155,
                237
              ],
              "accounts": [
                {
                  "name": "owner",
                  "writable": true,
                  "signer": true
                },
                {
                  "name": "state",
                  "writable": true,
                  "pda": {
                    "seeds": [
                      {
                        "kind": "const",
                        "value": [
                          114,
                          101,
                          119,
                          97,
                          114,
                          100
                        ]
                      },
                      {
                        "kind": "account",
                        "path": "owner"
                      }
                    ]
                  }
                },
                {
                  "name": "system_program",
                  "address": "11111111111111111111111111111111"
                }
              ],
              "args": []
            },
            {
              "name": "claim",
              "discriminator": [
                62,
                198,
                214,
                193,
                213,
                159,
                108,
                210
              ],
              "accounts": [
                {
                  "name": "owner",
                  "signer": true
                },
                {
                  "name": "state",
                  "writable": true
                }
              ],
              "args": []
            }
          ],
          "accounts": [
            {
              "name": "Player",
              "discriminator": [
                205,
                222,
                112,
                7,
                165,
                155,
                206,
                218
              ]
            }
          ],
          "events": [],
          "errors": [
            {
              "code": 6000,
              "name": "WrongOwner",
              "msg": "Only the player can claim XP"
            },
            {
              "code": 6001,
              "name": "AlreadyClaimed",
              "msg": "This player already claimed the reward"
            }
          ],
          "types": [
            {
              "name": "Player",
              "type": {
                "kind": "struct",
                "fields": [
                  {
                    "name": "owner",
                    "type": "pubkey"
                  },
                  {
                    "name": "xp",
                    "type": "u64"
                  },
                  {
                    "name": "claimed",
                    "type": "bool"
                  }
                ]
              }
            }
          ]
        },
        "zip": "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"
      },
      {
        "source": "import { type Init, type Mut, type Pubkey, type Signer,\n  type SystemProgram, type u64, require } from \"typehelm\";\n\nexport interface Player {\n  owner: Pubkey;\n  xp: u64;\n  claimed: boolean;\n}\n\nexport enum RewardError {\n  WrongOwner = \"Only the player can claim XP\",\n  AlreadyClaimed = \"This player already claimed the reward\",\n}\n\nexport function initialize(owner: Mut\u003cSigner>,\n  state: Init\u003cPlayer>, systemProgram: SystemProgram): void {\n  state.create(owner, [\"reward\", owner.key]);\n  state.owner = owner.key;\n  state.xp = 0n;\n  state.claimed = false;\n}\n\nexport function claim(owner: Signer, state: Mut\u003cPlayer>): void {\n  require(state.owner === owner.key, RewardError.WrongOwner);\n  require(!state.claimed, RewardError.AlreadyClaimed);\n  state.xp += 250n;\n  state.claimed = true;\n}\n",
        "before": {
          "xp": "0",
          "claimed": false
        },
        "after": {
          "xp": "250",
          "claimed": true
        },
        "idl": {
          "address": "11111111111111111111111111111112",
          "metadata": {
            "name": "reward",
            "version": "0.1.0",
            "spec": "0.1.0",
            "description": "Built with TypeHelm"
          },
          "instructions": [
            {
              "name": "initialize",
              "discriminator": [
                175,
                175,
                109,
                31,
                13,
                152,
                155,
                237
              ],
              "accounts": [
                {
                  "name": "owner",
                  "writable": true,
                  "signer": true
                },
                {
                  "name": "state",
                  "writable": true,
                  "pda": {
                    "seeds": [
                      {
                        "kind": "const",
                        "value": [
                          114,
                          101,
                          119,
                          97,
                          114,
                          100
                        ]
                      },
                      {
                        "kind": "account",
                        "path": "owner"
                      }
                    ]
                  }
                },
                {
                  "name": "system_program",
                  "address": "11111111111111111111111111111111"
                }
              ],
              "args": []
            },
            {
              "name": "claim",
              "discriminator": [
                62,
                198,
                214,
                193,
                213,
                159,
                108,
                210
              ],
              "accounts": [
                {
                  "name": "owner",
                  "signer": true
                },
                {
                  "name": "state",
                  "writable": true
                }
              ],
              "args": []
            }
          ],
          "accounts": [
            {
              "name": "Player",
              "discriminator": [
                205,
                222,
                112,
                7,
                165,
                155,
                206,
                218
              ]
            }
          ],
          "events": [],
          "errors": [
            {
              "code": 6000,
              "name": "WrongOwner",
              "msg": "Only the player can claim XP"
            },
            {
              "code": 6001,
              "name": "AlreadyClaimed",
              "msg": "This player already claimed the reward"
            }
          ],
          "types": [
            {
              "name": "Player",
              "type": {
                "kind": "struct",
                "fields": [
                  {
                    "name": "owner",
                    "type": "pubkey"
                  },
                  {
                    "name": "xp",
                    "type": "u64"
                  },
                  {
                    "name": "claimed",
                    "type": "bool"
                  }
                ]
              }
            }
          ]
        },
        "zip": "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"
      },
      {
        "source": "import { type Init, type Mut, type Pubkey, type Signer,\n  type SystemProgram, type u64, require } from \"typehelm\";\n\nexport interface Player {\n  owner: Pubkey;\n  xp: u64;\n  claimed: boolean;\n}\n\nexport enum RewardError {\n  WrongOwner = \"Only the player can claim XP\",\n  AlreadyClaimed = \"This player already claimed the reward\",\n}\n\nexport function initialize(owner: Mut\u003cSigner>,\n  state: Init\u003cPlayer>, systemProgram: SystemProgram): void {\n  state.create(owner, [\"reward\", owner.key]);\n  state.owner = owner.key;\n  state.xp = 0n;\n  state.claimed = false;\n}\n\nexport function claim(owner: Signer, state: Mut\u003cPlayer>): void {\n  require(state.owner === owner.key, RewardError.WrongOwner);\n  require(!state.claimed, RewardError.AlreadyClaimed);\n  state.xp += 100;\n  state.claimed = true;\n}\n",
        "error": "26:3  Operator '+=' cannot be applied to types 'bigint' and '100'.\nhint: integers (u64, u32, i64 …) are bigint in TypeHelm: write 1n, not 1, and take u64, not number"
      }
    ]
  }
};
