use aiken/crypto.{VerificationKeyHash}

/// One BPMN task compiled to a state transition. States and task ids are the
/// snake_case names from the model (`pl:fromState`, `pl:toState`, `pl:taskId`)
/// as UTF-8 bytes; `role` indexes the instance's participant list, in the order
/// the compiler lists the model's roles.
pub type Transition {
  task: ByteArray,
  from: ByteArray,
  to: ByteArray,
  role: Int,
  evidence_required: Bool,
}

/// The compiled process model that parameterises the generic validator.
/// Because it is a script parameter, it is part of the script hash, so the
/// policy ID of every instance commits to exactly this transition table.
pub type ProcessModel {
  /// SHA-256 of the BPMN file the table was compiled from.
  model_hash: ByteArray,
  initial_state: ByteArray,
  role_count: Int,
  transitions: List<Transition>,
}

pub type GenericDatum {
  instance_id: ByteArray,
  model_hash: ByteArray,
  state: ByteArray,
  step: Int,
  /// One verification key hash per model role, in role order.
  participants: List<VerificationKeyHash>,
  latest_evidence_hash: ByteArray,
}

pub type GenericRedeemer {
  ExecuteTask { task: ByteArray, evidence_hash: ByteArray }
}

pub type GenericMintRedeemer {
  StartProcess
}
