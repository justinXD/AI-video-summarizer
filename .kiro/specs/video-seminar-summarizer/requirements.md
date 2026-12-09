# Requirements Document

## Título: Video Seminar Summarizer

## Introduction

Video Seminar Summarizer es un flujo serverless en AWS que genera resúmenes en Markdown de seminarios virtuales grabados en MP4 (40 a ~70 minutos de duración). El usuario sube uno o varios videos a un bucket S3 de origen; el sistema valida cada archivo, evita regenerar resúmenes existentes, transcribe el audio en español sin diarización mediante Amazon Transcribe, genera un resumen con un modelo de Amazon Bedrock mediante un proceso map-reduce, guarda el resultado en un bucket S3 de destino sin sobrescribir resúmenes previos, y notifica por correo electrónico (Amazon SNS) cuando el lote de videos termina de procesarse, incluidos los lotes en los que no se encoló ningún video. El sistema se implementa como infraestructura como código con AWS CDK en TypeScript, Lambdas en TypeScript, un único entorno en `us-east-1`, y se despliega mediante GitHub Actions con autenticación OIDC a través de CloudFormation. Este documento deriva los requisitos del documento de diseño aprobado (`design.md`) y cubre validación de carga, mensajería y colas de fallas, transcripción, resumen, almacenamiento idempotente, cierre de lote y notificación, seguridad, observabilidad, infraestructura, costos, documentación y validación de calidad del modelo.

## Glossary

- **Sistema**: el conjunto completo de componentes de Video Seminar Summarizer (Lambdas, colas, state machine, buckets, tabla de estado, notificaciones e infraestructura).
- **Validador**: la Lambda `ValidateAndEnqueue`, que valida cada objeto subido al bucket de origen y decide si se encola, se omite o se rechaza.
- **Resumidor**: la Lambda `SummarizeTranscript`, que lee la transcripción, genera el resumen con Bedrock y lo guarda en el bucket de destino.
- **Verificador_de_lote**: la Lambda `CheckQueueDrained`, que registra el resultado de cada video, determina si un lote terminó y publica la notificación de finalización.
- **Maquina_de_estados**: el state machine de AWS Step Functions (Standard) que orquesta la transcripción, el resumen y el registro de resultado de cada video.
- **Bucket_origen**: el bucket S3 donde el usuario sube los videos `.mp4`.
- **Bucket_destino**: el bucket S3 donde se guardan los resúmenes `.md` finales.
- **Bucket_transcripciones**: el bucket S3 donde Amazon Transcribe escribe el JSON intermedio de la transcripción.
- **Cola_de_trabajo**: la cola SQS que recibe un mensaje por cada video válido y nuevo.
- **DLQ_de_trabajo**: la cola SQS de mensajes fallidos asociada a la Cola_de_trabajo (mensajes que agotaron los reintentos de entrega o que corresponden a ejecuciones fallidas de la Maquina_de_estados).
- **DLQ_del_validador**: la cola SQS que recibe las entregas fallidas de la invocación asíncrona del Validador y de las invocaciones fallidas de EventBridge Scheduler.
- **Tabla_de_lote**: la tabla DynamoDB que registra el estado de cada lote y de cada video dentro del lote.
- **Lote**: el conjunto de videos registrados (encolados, omitidos o rechazados) mientras no transcurra el Periodo_de_reposo sin nueva actividad y sin videos pendientes.
- **Periodo_de_reposo**: el tiempo mínimo (600 segundos por defecto, configurable) sin actividad y sin videos pendientes que debe transcurrir antes de cerrar un Lote.
- **Programador_de_cierre**: el mecanismo de EventBridge Scheduler que invoca al Verificador_de_lote en modo `BATCH_CHECK` para cerrar lotes que no generaron ninguna ejecución de la Maquina_de_estados.
- **Topic_de_notificaciones**: el topic de Amazon SNS que envía el correo de finalización de lote y las alertas de las colas de fallas.
- **Perfil_de_inferencia**: el perfil de inferencia entre regiones de Amazon Bedrock con prefijo `us.`, que enruta la inferencia a regiones de EE. UU.
- **Clave_CMK**: la clave maestra administrada por el cliente (KMS) usada para cifrar los recursos del Sistema.

## Requirements

### Requirement 1: Carga y validación de videos

**User Story:** Como usuario del flujo, quiero subir videos MP4 a un bucket S3 y que el sistema valide automáticamente cada archivo, para que solo los videos válidos y nuevos se procesen.

#### Acceptance Criteria

1. WHEN un usuario sube un objeto al Bucket_origen, THE Validador SHALL evaluar el objeto para determinar si corresponde encolarlo, omitirlo o rechazarlo.
2. IF la clave del objeto no termina en la extensión `.mp4` (sin distinguir mayúsculas), THEN THE Validador SHALL rechazar el objeto con la razón `invalid-extension` sin encolar ningún mensaje.
3. IF la clave del objeto no cumple con la lista blanca de caracteres permitidos o contiene la secuencia `..`, THEN THE Validador SHALL rechazar el objeto con la razón `invalid-key` sin encolar ningún mensaje.
4. IF el tamaño del objeto es 0 bytes, THEN THE Validador SHALL rechazar el objeto con la razón `empty-object` sin encolar ningún mensaje.
5. IF el tamaño del objeto supera 2 147 483 648 bytes (2 GiB), THEN THE Validador SHALL rechazar el objeto con la razón `too-large` sin encolar ningún mensaje.
6. WHEN el Validador verifica un objeto que supera las comprobaciones de clave, extensión y tamaño, THE Validador SHALL leer los primeros bytes del objeto y verificar la firma `ftyp` correspondiente al formato MP4.
7. IF la firma `ftyp` no está presente en los bytes leídos, THEN THE Validador SHALL rechazar el objeto con la razón `invalid-signature` sin encolar ningún mensaje.
8. WHEN el Validador rechaza un objeto, THE Validador SHALL registrar el video en la Tabla_de_lote con estado `REJECTED` y SHALL emitir una métrica estructurada sin incluir contenido del archivo.
9. IF el Validador rechaza un objeto, THEN THE Validador SHALL hacerlo sin realizar ninguna operación de escritura sobre el Bucket_origen.

### Requirement 2: No regeneración de resúmenes existentes

**User Story:** Como usuario del flujo, quiero que el sistema no vuelva a generar un resumen si ya existe uno para la misma clave de video, para evitar costo duplicado y resultados inconsistentes.

#### Acceptance Criteria

1. WHEN el Validador procesa un objeto que pasó las validaciones de formato, THE Validador SHALL comprobar en el Bucket_destino si ya existe un resumen para la clave calculada correspondiente.
2. IF ya existe un resumen en el Bucket_destino para la clave calculada, THEN THE Validador SHALL omitir el video con el resultado `skip-already-summarized` sin comparar el etag, el tamaño ni la fecha del objeto.
3. WHEN el Validador omite un video por resumen existente, THE Validador SHALL registrar el video en la Tabla_de_lote con estado `SKIPPED` y SHALL emitir una métrica estructurada.
4. THE Resumidor SHALL escribir el objeto de resumen en el Bucket_destino utilizando una escritura condicional que falla si el objeto ya existe.
5. IF la escritura condicional del resumen falla porque el objeto ya existe, THEN THE Resumidor SHALL tratar el resultado como éxito sin sobrescribir el contenido existente.
6. WHERE un video con la misma clave se vuelve a subir con un etag, tamaño o fecha distintos pero el resumen ya existe, THE Sistema SHALL omitir el nuevo evento sin generar una nueva transcripción ni un nuevo resumen.

### Requirement 3: Encolado de trabajo y colas de fallas

**User Story:** Como operador del sistema, quiero que cada video válido se encole de forma confiable y que los fallos de entrega o de procesamiento queden visibles en colas de fallas, para poder diagnosticar y reprocesar sin perder trabajo.

#### Acceptance Criteria

1. WHEN el Validador determina que un objeto debe encolarse, THE Validador SHALL registrar el video en la Tabla_de_lote con estado `PENDING` antes de enviar el mensaje a la Cola_de_trabajo.
2. WHEN el Validador envía un mensaje a la Cola_de_trabajo, THE Validador SHALL incluir en el mensaje la versión de esquema, el bucket, la clave, el etag, el tamaño, un identificador de trabajo determinista, la clave de resumen calculada y la marca de tiempo de envío.
3. THE Cola_de_trabajo SHALL tener configurada una política de redirección hacia la DLQ_de_trabajo tras un número máximo de intentos de recepción.
4. IF una entrega asíncrona del Validador falla tras agotar los reintentos automáticos, THEN THE Sistema SHALL enviar el evento a la DLQ_del_validador.
5. IF una ejecución de la Maquina_de_estados termina en estado de fallo, THEN THE Maquina_de_estados SHALL enviar un mensaje a la DLQ_de_trabajo con el cuerpo del mensaje de trabajo original y con el nombre y la causa del error.
6. WHILE un registro individual de un evento de carga falla por un error transitorio, THE Validador SHALL continuar procesando el resto de los registros del mismo evento sin que el fallo de uno impida encolar los demás.
7. THE Cola_de_trabajo, la DLQ_de_trabajo y la DLQ_del_validador SHALL estar cifradas con la Clave_CMK.

### Requirement 4: Transcripción en español sin diarización

**User Story:** Como usuario del flujo, quiero que el audio de cada seminario se transcriba en español sin separar por hablante, para obtener un texto base consistente para el resumen.

#### Acceptance Criteria

1. WHEN un mensaje de trabajo inicia una ejecución de la Maquina_de_estados, THE Maquina_de_estados SHALL iniciar un trabajo de transcripción en Amazon Transcribe con un nombre de trabajo determinista basado en el identificador de trabajo del mensaje.
2. THE Maquina_de_estados SHALL configurar cada trabajo de transcripción con el código de idioma de español definido en la configuración del Sistema.
3. THE Maquina_de_estados SHALL iniciar cada trabajo de transcripción sin habilitar la identificación de hablantes.
4. IF Amazon Transcribe responde con un error de conflicto porque el trabajo de transcripción ya existe, THEN THE Maquina_de_estados SHALL tratarlo como una condición tolerable y continuar con la verificación periódica del estado del trabajo.
5. WHILE un trabajo de transcripción está en progreso, THE Maquina_de_estados SHALL consultar su estado de forma periódica hasta un número máximo de intentos configurado.
6. IF el trabajo de transcripción termina en estado fallido o se supera el número máximo de intentos de consulta, THEN THE Maquina_de_estados SHALL registrar el video como fallido sin continuar hacia el resumen.
7. WHEN un trabajo de transcripción termina correctamente, THE Maquina_de_estados SHALL continuar con la etapa de resumen usando el resultado de la transcripción guardado en el Bucket_transcripciones.
8. THE transcripción procesada por el Sistema SHALL no contener etiquetas de identificación de hablante.
9. IF el resultado de la transcripción no contiene palabras, THEN THE Resumidor SHALL registrar el video como fallido sin generar un resumen.

### Requirement 5: Resumen del contenido con Amazon Bedrock

**User Story:** Como usuario del flujo, quiero que el sistema genere un resumen completo y fiel del contenido del seminario usando un modelo de lenguaje, para no tener que ver el video completo.

#### Acceptance Criteria

1. WHEN la transcripción de un video está disponible, THE Resumidor SHALL generar un resumen del contenido mediante llamadas a Amazon Bedrock utilizando el Perfil_de_inferencia configurado.
2. THE Sistema SHALL usar como modelo por defecto para ambas fases del resumen un identificador de modelo Claude Haiku 4.5 con prefijo `us.`, configurable mediante parámetros de CDK sin cambios de código.
3. IF el total estimado de tokens de la transcripción no supera el umbral de una sola pasada configurado, THEN THE Resumidor SHALL generar el resumen con una única llamada al modelo de consolidación.
4. IF el total estimado de tokens de la transcripción supera el umbral de una sola pasada configurado, THEN THE Resumidor SHALL dividir la transcripción en fragmentos, generar notas por fragmento mediante llamadas independientes (fase map) y consolidar las notas en un único resumen mediante una llamada adicional (fase reduce).
5. WHILE se ejecutan las llamadas de la fase map, THE Resumidor SHALL limitar el número de llamadas simultáneas a Amazon Bedrock al valor de concurrencia configurado.
6. THE Resumidor SHALL preservar el orden de los fragmentos al consolidar las notas en el resumen final.
7. THE Resumidor SHALL generar los prompts del modelo y el resumen final en idioma español.
8. IF el tiempo restante de ejecución de la Lambda cae por debajo del margen de seguridad configurado antes de iniciar una llamada a Bedrock, THEN THE Resumidor SHALL interrumpir el proceso sin escribir un resultado parcial en el Bucket_destino.
9. IF Amazon Bedrock responde con un error de limitación de tasa, THEN THE Resumidor SHALL reintentar la llamada según la política de reintentos configurada antes de propagar el error.
10. THE Resumidor SHALL delimitar el texto de la transcripción dentro del prompt enviado al modelo de forma que el modelo no interprete su contenido como instrucciones.

### Requirement 6: Almacenamiento del resumen en formato Markdown

**User Story:** Como usuario del flujo, quiero recibir el resumen de cada seminario como un archivo Markdown estructurado en el bucket de destino, para poder consultarlo fácilmente.

#### Acceptance Criteria

1. WHEN el Resumidor genera un resumen, THE Resumidor SHALL dar formato al resultado como un documento Markdown que incluye metadatos de origen, título, resumen ejecutivo, temas tratados, datos y cifras clave, decisiones y conclusiones, preguntas y respuestas, y puntos pendientes.
2. THE Resumidor SHALL calcular la clave de destino del resumen como una función determinista de la clave de origen, sustituyendo la extensión `.mp4` por `.md` bajo el prefijo correspondiente al Bucket_destino.
3. WHEN el Resumidor guarda el resumen, THE Resumidor SHALL escribir el objeto en el Bucket_destino usando una condición que impide sobrescribir un objeto existente en la misma clave.
4. THE Bucket_destino SHALL tener habilitado el versionado y SHALL estar cifrado con la Clave_CMK.
5. THE resumen Markdown generado SHALL comenzar con un encabezado de nivel uno o con metadatos de encabezado (front matter) y SHALL no contener texto fuera de la estructura solicitada.

### Requirement 7: Verificación de cola vacía y cierre de lote

**User Story:** Como operador del sistema, quiero que el sistema determine de forma confiable cuándo un lote de videos terminó de procesarse, para enviar una única notificación de finalización por lote.

#### Acceptance Criteria

1. WHEN una ejecución de la Maquina_de_estados termina, ya sea con éxito o con fallo, THE Maquina_de_estados SHALL invocar al Verificador_de_lote con el resultado del video.
2. WHEN el Verificador_de_lote recibe el resultado de un video, THE Verificador_de_lote SHALL actualizar el estado de ese video en la Tabla_de_lote de `PENDING` a un estado final mediante una escritura condicional que no cambia el resultado si se repite la invocación.
3. THE Verificador_de_lote SHALL considerar un lote terminado únicamente cuando no quedan videos en estado `PENDING` en la Tabla_de_lote, la Cola_de_trabajo no tiene mensajes visibles, en vuelo ni demorados, y ha transcurrido al menos el Periodo_de_reposo desde la última actividad registrada del lote.
4. IF no quedan videos pendientes pero el lote no ha alcanzado el Periodo_de_reposo, THEN THE Verificador_de_lote SHALL solicitar una nueva verificación diferida en lugar de cerrar el lote de inmediato.
5. THE Sistema SHALL limitar a un máximo de 6 el número de verificaciones diferidas sucesivas por lote antes de considerar la situación como una excepción observable.
6. WHEN el Verificador_de_lote determina que un lote está terminado, THE Verificador_de_lote SHALL intentar cerrar el lote mediante una actualización condicional que cambia el estado de `OPEN` a `CLOSED` y que solo puede completarse una vez por lote.
7. IF dos o más invocaciones del Verificador_de_lote intentan cerrar el mismo lote de forma concurrente, THEN THE Sistema SHALL permitir que únicamente una de ellas complete la transición de cierre.
8. THE Periodo_de_reposo SHALL ser de 600 segundos por defecto y SHALL ser configurable sin cambios de código.

### Requirement 8: Cierre de lotes sin ejecuciones de la máquina de estados

**User Story:** Como usuario del flujo, quiero recibir una notificación incluso cuando todos los videos de un lote fueron omitidos o rechazados, para saber que mi carga terminó de procesarse aunque no se haya generado ningún resumen nuevo.

#### Acceptance Criteria

1. WHEN el Validador termina de procesar los registros de un evento y ninguno de ellos resultó en un video encolado, y no quedan videos pendientes en el lote, THE Validador SHALL programar una verificación de cierre diferida mediante el Programador_de_cierre.
2. THE Validador SHALL programar la verificación de cierre con un nombre determinista por lote y número de verificación, de modo que eventos duplicados o concurrentes del mismo lote no generen más de una verificación programada por cada número de verificación.
3. IF el Programador_de_cierre responde con un error de conflicto porque la verificación ya está programada, THEN THE Validador SHALL tratarlo como una condición exitosa.
4. WHEN el Programador_de_cierre invoca al Verificador_de_lote en modo de verificación de lote, THE Verificador_de_lote SHALL aplicar el mismo criterio de Periodo_de_reposo y la misma transición condicional de cierre que la ruta activada por la Maquina_de_estados.
5. IF al evaluar una verificación de lote programada quedan videos en estado `PENDING`, THEN THE Verificador_de_lote SHALL finalizar sin reprogramar ni cerrar el lote.
6. IF al evaluar una verificación de lote programada no quedan videos pendientes pero el lote aún no alcanzó el Periodo_de_reposo y el número de verificaciones programadas es menor que el máximo configurado, THEN THE Verificador_de_lote SHALL programar la siguiente verificación diferida.
7. IF el número de verificaciones programadas alcanza el máximo configurado sin que el lote se cierre, THEN THE Sistema SHALL emitir una métrica observable de agotamiento de verificaciones.

### Requirement 9: Notificación de finalización de lote por correo

**User Story:** Como usuario del flujo, quiero recibir un correo cuando mi lote de videos termine de procesarse, con un resumen de cuántos videos se procesaron, omitieron, fallaron o rechazaron, para saber el resultado sin revisar manualmente cada video.

#### Acceptance Criteria

1. WHEN el Verificador_de_lote completa la transición de cierre de un lote, THE Verificador_de_lote SHALL publicar un único mensaje de finalización en el Topic_de_notificaciones para ese lote.
2. THE mensaje de finalización SHALL incluir el identificador del lote, las marcas de tiempo de inicio y fin, y los conteos de videos procesados con éxito, omitidos, fallidos y rechazados.
3. THE suma de los conteos de procesados, omitidos, fallidos y rechazados en el mensaje de finalización SHALL ser igual al número total de videos registrados en el lote al momento del cierre.
4. FOR ALL lotes del Sistema, a lo sumo un mensaje de finalización SHALL publicarse por lote, incluso ante ejecuciones concurrentes, reintentos de la Maquina_de_estados o invocaciones duplicadas del Programador_de_cierre.
5. IF la publicación del mensaje de finalización falla, THEN THE Verificador_de_lote SHALL revertir el estado del lote a abierto mediante una actualización condicional y SHALL propagar el error para que la Maquina_de_estados reintente la operación.
6. THE Topic_de_notificaciones SHALL requerir una suscripción de correo electrónico configurada mediante un parámetro del Sistema, sin un valor por defecto ni una dirección incluida en el código fuente.
7. IF el destinatario no ha confirmado la suscripción de correo de Amazon SNS, THEN THE Sistema SHALL continuar procesando los lotes sin que la falta de confirmación interrumpa el flujo de trabajo.

### Requirement 10: Alertas de fallas mediante las colas de mensajes fallidos

**User Story:** Como operador del sistema, quiero recibir una alerta cuando aparezcan mensajes en las colas de fallas, para poder investigar y reprocesar antes de que el problema pase inadvertido.

#### Acceptance Criteria

1. THE Sistema SHALL configurar una alarma sobre la DLQ_de_trabajo que se activa cuando el número de mensajes visibles es mayor que cero.
2. THE Sistema SHALL configurar una alarma sobre la DLQ_del_validador que se activa cuando el número de mensajes visibles es mayor que cero.
3. WHEN cualquiera de las alarmas de las colas de fallas se activa, THE Sistema SHALL publicar una notificación en el Topic_de_notificaciones que identifica el origen de la falla.
4. THE Sistema SHALL configurar una alarma sobre la métrica de agotamiento de verificaciones de cierre de lote descrita en el Requirement 8, con notificación hacia el Topic_de_notificaciones.

### Requirement 11: Cifrado y mínimo privilegio

**User Story:** Como responsable de seguridad, quiero que todos los datos en tránsito y en reposo estén cifrados y que cada componente tenga solo los permisos que necesita, para reducir el riesgo de exposición de información.

#### Acceptance Criteria

1. THE Sistema SHALL cifrar en reposo los buckets S3, la Cola_de_trabajo, la DLQ_de_trabajo, la DLQ_del_validador, la Tabla_de_lote y el Topic_de_notificaciones utilizando la Clave_CMK.
2. THE Sistema SHALL bloquear el acceso público a todos los buckets S3 y SHALL exigir transporte cifrado (TLS) en las políticas de los buckets, la cola y el topic.
3. THE Sistema SHALL asignar a cada rol de IAM únicamente las acciones y los recursos necesarios para su función, sin usar comodines en las acciones ni en los recursos salvo cuando el servicio de AWS lo exija explícitamente.
4. THE política de IAM para `bedrock:InvokeModel` SHALL limitar el acceso al ARN del Perfil_de_inferencia configurado y a los ARN del modelo de fundación en las regiones de destino configuradas, sin conceder acceso a otros modelos o perfiles.
5. THE rol de EventBridge Scheduler SHALL tener permiso para invocar únicamente la función Lambda del Verificador_de_lote.

### Requirement 12: Protección de datos sensibles en registros y notificaciones

**User Story:** Como responsable de seguridad, quiero que el contenido de las transcripciones y los resúmenes nunca aparezca en registros de actividad ni en correos, para proteger la confidencialidad de la información de los seminarios.

#### Acceptance Criteria

1. THE Sistema SHALL no incluir el texto de la transcripción ni del resumen en ningún registro de actividad (logs).
2. THE registros de actividad del Sistema SHALL contener únicamente claves, contadores, duraciones y nombres de error, sin datos de contenido.
3. THE Maquina_de_estados SHALL configurarse para no incluir los datos de entrada ni de salida de cada paso en los registros de ejecución.
4. THE mensaje de finalización de lote enviado por correo SHALL contener únicamente el identificador del lote, conteos y marcas de tiempo, sin nombres de archivo, claves de objeto, transcripciones ni resúmenes.
5. THE Tabla_de_lote SHALL almacenar únicamente identificadores de trabajo derivados (hash), estados y marcas de tiempo, sin nombres de archivo ni contenido de los videos.
6. THE Sistema SHALL no almacenar la dirección de correo de notificación ni ningún secreto en el código fuente del repositorio.

### Requirement 13: Observabilidad

**User Story:** Como operador del sistema, quiero poder monitorear la salud del flujo mediante registros estructurados y métricas, para detectar y diagnosticar problemas de forma oportuna.

#### Acceptance Criteria

1. WHEN el Validador rechaza u omite un video, THE Validador SHALL emitir una métrica estructurada específica para cada caso (rechazo u omisión).
2. WHEN el Verificador_de_lote cierra un lote, THE Verificador_de_lote SHALL emitir un registro estructurado con los conteos de finalización y una métrica de trabajo pendiente.
3. THE Sistema SHALL configurar un período de retención para los registros de CloudWatch Logs de todas las funciones Lambda y de la Maquina_de_estados.
4. THE Sistema SHALL configurar alarmas de CloudWatch para las condiciones descritas en el Requirement 10, con notificación hacia el Topic_de_notificaciones.

### Requirement 14: Infraestructura como código con AWS CDK

**User Story:** Como desarrollador del sistema, quiero que toda la infraestructura esté definida como código en TypeScript, para que los despliegues sean reproducibles y revisables.

#### Acceptance Criteria

1. THE Sistema SHALL definir toda su infraestructura mediante AWS CDK en TypeScript, organizada en un único stack de CloudFormation.
2. THE funciones Lambda del Sistema SHALL implementarse en TypeScript y empaquetarse mediante un proceso de bundling.
3. THE Sistema SHALL desplegarse en un único entorno fijo en la región `us-east-1`, sin stages ni sufijos de nombre por entorno.
4. THE Sistema SHALL aplicar una política de retención de datos (`RETAIN`) a los buckets de origen y de destino y a la Clave_CMK, y una política de destrucción (`DESTROY`) a los recursos intermedios o efímeros.

### Requirement 15: Despliegue automatizado con GitHub Actions y OIDC

**User Story:** Como desarrollador del sistema, quiero que los despliegues se realicen de forma automática mediante GitHub Actions usando autenticación federada, para no depender de credenciales de larga duración.

#### Acceptance Criteria

1. THE Sistema SHALL autenticar los despliegues de GitHub Actions mediante un proveedor OIDC y un rol de IAM asumible únicamente desde el repositorio y el entorno de despliegue configurados.
2. THE Sistema SHALL no utilizar credenciales de AWS de larga duración almacenadas como secretos en el repositorio.
3. WHEN se ejecuta un flujo de trabajo de integración continua sobre una solicitud de cambios, THE Sistema SHALL ejecutar pruebas automatizadas y una síntesis de CloudFormation sin usar credenciales de AWS.
4. WHEN se ejecuta un flujo de trabajo de despliegue, THE Sistema SHALL desplegar el stack mediante CloudFormation mediante `cdk deploy` mediante el rol asumido por OIDC.
5. THE dirección de correo de notificación SHALL pasarse al despliegue mediante un secreto del repositorio y SHALL leerse en tiempo de despliegue sin almacenarse en el código fuente.

### Requirement 16: Estimación de costos

**User Story:** Como responsable del presupuesto, quiero conocer una estimación de costos mensuales del sistema para un volumen de referencia, para decidir si el diseño es viable económicamente.

#### Acceptance Criteria

1. THE documentación del Sistema SHALL incluir una estimación de costo mensual para un lote de referencia de 20 videos de 60 minutos y 150 MB cada uno.
2. THE estimación de costos SHALL desglosar el costo por servicio de AWS utilizado, incluidos Amazon Transcribe, Amazon Bedrock, AWS Lambda, AWS Step Functions, Amazon S3, AWS KMS, Amazon DynamoDB, Amazon SNS y Amazon EventBridge Scheduler.
3. THE estimación de costos SHALL presentar al menos dos escenarios de modelo de Bedrock (el modelo por defecto y una alternativa de mayor costo y capacidad).
4. THE documentación del Sistema SHALL indicar las salvedades y los supuestos de volumen utilizados para calcular la estimación.

### Requirement 17: Documentación del sistema

**User Story:** Como futuro mantenedor del sistema, quiero contar con documentación de arquitectura, operación y mensajes, para poder modificar el sistema sin tener que inferir su comportamiento únicamente del código.

#### Acceptance Criteria

1. THE Sistema SHALL contar con un documento de arquitectura que describe los componentes, el flujo de datos y las decisiones de diseño, con diagramas en un formato basado en texto.
2. THE Sistema SHALL contar con un documento operativo que describe el despliegue, las variables de configuración, el procedimiento de redrive de las colas de fallas y la solución de problemas conocidos.
3. THE Sistema SHALL contar con un documento que describe el contrato del mensaje de la Cola_de_trabajo y la estructura del resumen Markdown.
4. THE funciones, clases y módulos públicos del código del Sistema SHALL incluir comentarios de documentación en el formato idiomático de TypeScript.

### Requirement 18: Validación de calidad del modelo (T-EVAL)

**User Story:** Como responsable de calidad, quiero validar que el modelo de Bedrock por defecto produce resúmenes fieles al contenido original antes de declarar el sistema listo para uso general, para evitar que el ahorro de costo comprometa la utilidad del resumen.

#### Acceptance Criteria

1. THE Sistema SHALL proveer un script local, independiente del despliegue de infraestructura, que ejecute el mismo código de resumen de producción contra una transcripción existente con distintas configuraciones de modelo.
2. WHEN se ejecuta la evaluación de calidad del modelo, THE script SHALL generar un resumen por cada configuración de modelo evaluada y un registro de uso de tokens, duración y costo estimado por configuración.
3. THE procedimiento de evaluación SHALL requerir la elaboración previa de una lista de hechos verificables de referencia, extraída de la transcripción antes de revisar los resúmenes generados.
4. THE resultado de la evaluación de calidad del modelo SHALL registrarse en un documento del repositorio sin incluir contenido real de los seminarios evaluados.
5. THE tarea de validación de calidad del modelo SHALL no bloquear el desarrollo ni el despliegue de la infraestructura del Sistema.
6. IF el modelo por defecto cubre al menos el 90 % de los hechos de referencia en los seminarios evaluados y no introduce datos falsos, THEN THE Sistema SHALL mantener el modelo por defecto configurado.
7. IF el modelo por defecto no cumple el criterio de cobertura o introduce datos falsos, THEN THE Sistema SHALL permitir cambiar el identificador del modelo de consolidación o de ambas fases mediante un parámetro de configuración, sin requerir cambios de código.

### Requirement 19: Aislamiento de región de los datos

**User Story:** Como responsable de cumplimiento, quiero que los datos persistentes del sistema permanezcan en una única región de AWS, para cumplir con los requisitos de residencia de datos del proyecto.

#### Acceptance Criteria

1. THE Sistema SHALL desplegar todos los recursos de AWS, salvo la inferencia de Amazon Bedrock, en la región `us-east-1`.
2. THE Sistema SHALL almacenar los videos, las transcripciones, los resúmenes, el estado del lote y los registros de actividad exclusivamente en `us-east-1`.
3. WHERE el Perfil_de_inferencia enruta una solicitud de inferencia a una región distinta de `us-east-1`, THE Sistema SHALL limitar ese enrutamiento a regiones de Estados Unidos y SHALL no persistir datos en esa región distinta.
4. THE Sistema SHALL no utilizar un perfil de inferencia de alcance global que pueda enrutar solicitudes fuera de Estados Unidos.
