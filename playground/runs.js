const playground = {
  "version": "0.59.0",
  "published": "0.59.0",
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
