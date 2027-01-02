const playground = {
  "version": "0.61.0",
  "published": "0.61.0",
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
