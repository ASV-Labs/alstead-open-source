package com.asaltyvet.alstead.wear

import android.media.MediaPlayer
import android.net.Uri
import android.widget.VideoView
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import kotlinx.coroutines.delay
import java.util.Locale
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.sin
import kotlin.random.Random

/**
 * Full-screen 60fps living Agent companion stage for Wear OS OLED.
 *
 * - Combines studio-3D-lit translucent violet-to-cyan A-ribbon sprites with live
 *   60fps procedural eyes, natural double-blinks, curious glances, and a cozy
 *   sleepy doze after extended idle.
 * - WORKING mode animates live scrolling cyan/violet code bars on the glowing
 *   miniature laptop, rhythmic typing micro-bob, flickering hood light, orbital
 *   energy comet, and rising typing sparks.
 * - 3 distinct playful tap-to-interact reactions (wink + sparks, joyful hop,
 *   curious tilt spin).
 * - Automatically pauses 60fps animations when the watch is not RESUMED to save
 *   battery, and supports zero-flash drop-in `res/raw/alstead_clip_<mood>.mp4`
 *   custom AI video loops.
 */
@Composable
fun AlsteadAgentStage(
  mood: AgentMood,
  onTapAgent: () -> Unit,
  modifier: Modifier = Modifier
) {
  val context = LocalContext.current
  val lifecycleOwner = LocalLifecycleOwner.current
  var isResumed by remember(lifecycleOwner) {
    mutableStateOf(lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED))
  }
  DisposableEffect(lifecycleOwner) {
    val observer = LifecycleEventObserver { _, _ ->
      isResumed = lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)
    }
    lifecycleOwner.lifecycle.addObserver(observer)
    onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
  }

  val rawClipId = remember(mood) {
    context.resources.getIdentifier(
      "alstead_clip_${mood.name.lowercase(Locale.ROOT)}",
      "raw",
      context.packageName
    )
  }

  if (rawClipId != 0) {
    DropInVideoStage(
      rawResId = rawClipId,
      isResumed = isResumed,
      onTap = onTapAgent,
      modifier = modifier
    )
    return
  }

  // Pause infinite animation drivers when watch enters ambient/background to save battery.
  val breathPhase: Float
  val orbitPhase: Float
  val pulsePhase: Float
  val flickerPhase: Float
  if (isResumed) {
    val infinite = rememberInfiniteTransition(label = "agent_life")
    breathPhase = infinite.animateFloat(
      initialValue = 0f,
      targetValue = (2.0 * PI).toFloat(),
      animationSpec = infiniteRepeatable(
        animation = tween(durationMillis = 3600, easing = LinearEasing),
        repeatMode = RepeatMode.Restart
      ),
      label = "breath"
    ).value
    orbitPhase = infinite.animateFloat(
      initialValue = 0f,
      targetValue = (2.0 * PI).toFloat(),
      animationSpec = infiniteRepeatable(
        animation = tween(durationMillis = 2200, easing = LinearEasing),
        repeatMode = RepeatMode.Restart
      ),
      label = "orbit"
    ).value
    pulsePhase = infinite.animateFloat(
      initialValue = 0f,
      targetValue = 1f,
      animationSpec = infiniteRepeatable(
        animation = tween(durationMillis = 1500, easing = FastOutSlowInEasing),
        repeatMode = RepeatMode.Restart
      ),
      label = "pulse"
    ).value
    flickerPhase = infinite.animateFloat(
      initialValue = 0f,
      targetValue = (2.0 * PI).toFloat(),
      animationSpec = infiniteRepeatable(
        animation = tween(durationMillis = 640, easing = LinearEasing),
        repeatMode = RepeatMode.Restart
      ),
      label = "flicker"
    ).value
  } else {
    breathPhase = 0f
    orbitPhase = 0f
    pulsePhase = 0f
    flickerPhase = 0f
  }

  // Cozy sleepy micro-state after 45s of quiet IDLE (instantly wakes on tap or mood change)
  var tapCounter by remember { mutableIntStateOf(0) }
  var sleepy by remember { mutableStateOf(false) }
  LaunchedEffect(mood, tapCounter, isResumed) {
    sleepy = false
    if (mood == AgentMood.IDLE && isResumed) {
      delay(45_000L)
      sleepy = true
    }
  }

  // Organic blinking loop (paused when not resumed)
  var blinkClosed by remember { mutableStateOf(false) }
  LaunchedEffect(mood, isResumed, sleepy) {
    if (!isResumed) {
      blinkClosed = false
      return@LaunchedEffect
    }
    while (true) {
      if (sleepy) {
        delay(1_800L)
        continue
      }
      val waitMs = when (mood) {
        AgentMood.WORKING -> Random.nextLong(2200L, 4200L)
        AgentMood.LISTENING -> Random.nextLong(3000L, 5000L)
        else -> Random.nextLong(2600L, 5400L)
      }
      delay(waitMs)
      blinkClosed = true
      delay(125L)
      blinkClosed = false
      if (mood == AgentMood.IDLE && Random.nextFloat() < 0.24f) {
        delay(165L)
        blinkClosed = true
        delay(105L)
        blinkClosed = false
      }
    }
  }
  val eyeOpenness by animateFloatAsState(
    targetValue = when {
      blinkClosed -> 0.08f
      sleepy -> 0.30f
      else -> 1f
    },
    animationSpec = tween(durationMillis = if (sleepy) 380 else 95, easing = FastOutSlowInEasing),
    label = "blink"
  )

  // Organic curious eye glances & subtle head tilt
  var targetLookX by remember { mutableFloatStateOf(0f) }
  var targetLookY by remember { mutableFloatStateOf(0f) }
  LaunchedEffect(mood, isResumed, sleepy) {
    if (!isResumed || sleepy) {
      targetLookX = 0f
      targetLookY = if (sleepy) 0.2f else 0f
      return@LaunchedEffect
    }
    while (true) {
      when (mood) {
        AgentMood.WORKING -> {
          // Eyes rapidly scan across the glowing laptop screen as if reading/typing code
          targetLookX = Random.nextFloat() * 1.4f - 0.7f
          targetLookY = 0.55f + Random.nextFloat() * 0.25f
          delay(Random.nextLong(380L, 880L))
        }
        AgentMood.THINKING -> {
          targetLookX = if (Random.nextBoolean()) 0.75f else -0.75f
          targetLookY = -0.35f
          delay(Random.nextLong(1200L, 2100L))
        }
        AgentMood.LISTENING -> {
          targetLookX = 0f
          targetLookY = -0.1f
          delay(1200L)
        }
        AgentMood.WAITING -> {
          targetLookX = if (Random.nextBoolean()) 0.5f else -0.5f
          targetLookY = -0.15f
          delay(1200L)
        }
        AgentMood.DONE -> {
          targetLookX = 0f
          targetLookY = 0f
          delay(1500L)
        }
        else -> {
          if (Random.nextFloat() < 0.52f) {
            targetLookX = 0f
            targetLookY = 0f
          } else {
            targetLookX = Random.nextFloat() * 1.5f - 0.75f
            targetLookY = Random.nextFloat() * 0.6f - 0.3f
          }
          delay(Random.nextLong(1700L, 3300L))
        }
      }
    }
  }

  val lookX by animateFloatAsState(
    targetValue = targetLookX,
    animationSpec = spring(stiffness = Spring.StiffnessLow, dampingRatio = 0.8f),
    label = "lookX"
  )
  val lookY by animateFloatAsState(
    targetValue = targetLookY,
    animationSpec = spring(stiffness = Spring.StiffnessLow, dampingRatio = 0.8f),
    label = "lookY"
  )

  // 3 rotating playful tap-to-interact reactions:
  // 0 = happy wink + sparks, 1 = joyful hop + bright smile, 2 = curious playful tilt
  var activeReaction by remember { mutableIntStateOf(-1) }
  val bounceScale = remember { Animatable(1f) }
  val hopOffsetY = remember { Animatable(0f) }
  val spinTiltZ = remember { Animatable(0f) }
  val sparkBurst = remember { Animatable(0f) }

  LaunchedEffect(tapCounter) {
    if (tapCounter == 0) return@LaunchedEffect
    // Settle any previously interrupted tap reaction so the Agent never gets stuck mid-pose.
    if (bounceScale.value != 1f) bounceScale.animateTo(1f, tween(durationMillis = 80))
    if (hopOffsetY.value != 0f) hopOffsetY.animateTo(0f, tween(durationMillis = 80))
    if (spinTiltZ.value != 0f) spinTiltZ.animateTo(0f, tween(durationMillis = 80))
    val reaction = (tapCounter - 1) % 3
    activeReaction = reaction
    sparkBurst.snapTo(1f)
    when (reaction) {
      0 -> {
        bounceScale.animateTo(1.11f, spring(stiffness = Spring.StiffnessMediumLow, dampingRatio = 0.45f))
        bounceScale.animateTo(1f, spring(stiffness = Spring.StiffnessLow, dampingRatio = 0.55f))
      }
      1 -> {
        hopOffsetY.animateTo(-18f, spring(stiffness = Spring.StiffnessMedium, dampingRatio = 0.5f))
        hopOffsetY.animateTo(0f, spring(stiffness = Spring.StiffnessLow, dampingRatio = 0.45f))
      }
      else -> {
        spinTiltZ.animateTo(10f, spring(stiffness = Spring.StiffnessMedium, dampingRatio = 0.5f))
        spinTiltZ.animateTo(-7f, spring(stiffness = Spring.StiffnessMedium, dampingRatio = 0.55f))
        spinTiltZ.animateTo(0f, spring(stiffness = Spring.StiffnessLow, dampingRatio = 0.6f))
      }
    }
    sparkBurst.animateTo(0f, tween(durationMillis = 460))
    delay(160L)
    activeReaction = -1
  }

  val laptopAlpha by animateFloatAsState(
    targetValue = if (mood == AgentMood.WORKING) 1f else 0f,
    animationSpec = tween(durationMillis = 420, easing = FastOutSlowInEasing),
    label = "laptopAlpha"
  )

  val moodScale by animateFloatAsState(
    targetValue = when (mood) {
      AgentMood.LISTENING -> 1.07f
      AgentMood.DONE -> 1.05f
      else -> 1f
    },
    animationSpec = spring(stiffness = Spring.StiffnessLow, dampingRatio = 0.7f),
    label = "moodScale"
  )

  // Subtle rhythmic typing micro-bob while working on laptop
  val typingCadence = if (mood == AgentMood.WORKING && isResumed) {
    sin((flickerPhase * 2f).toDouble()).toFloat() * 1.8f
  } else {
    0f
  }
  val floatY = sin(breathPhase.toDouble()).toFloat() * when {
    sleepy -> 3f
    mood == AgentMood.WORKING -> 3.0f
    mood == AgentMood.LISTENING -> 2.5f
    else -> 6f
  } + typingCadence + hopOffsetY.value

  val tiltY = lookX * 7.5f + cos(breathPhase.toDouble()).toFloat() * 2.2f
  val tiltX = -lookY * 5f + sin(breathPhase.toDouble() * 0.5).toFloat() * 1.5f

  Box(
    modifier = modifier
      .fillMaxSize()
      .background(Color.Black)
      .clickable(
        interactionSource = remember { MutableInteractionSource() },
        indication = null
      ) {
        tapCounter += 1
        onTapAgent()
      },
    contentAlignment = Alignment.Center
  ) {
    // Layer 1: Ambient mood aura, listening soundwaves, and WAITING amber halo
    Canvas(modifier = Modifier.fillMaxSize()) {
      val center = Offset(size.width * 0.5f, size.height * 0.50f)
      val baseRadius = size.minDimension * 0.44f

      val auraColor = when (mood) {
        AgentMood.LISTENING -> Color(0xFF38BDF8)
        AgentMood.WORKING -> Color(0xFF6366F1)
        AgentMood.WAITING -> Color(0xFFF59E0B)
        AgentMood.DONE -> Color(0xFF38BDF8)
        AgentMood.FAILED -> Color(0xFFEF4444)
        else -> Color(0xFF7C3AED)
      }
      val auraAlpha = (if (sleepy) 0.08f else 0.14f) + 0.06f * sin(breathPhase.toDouble()).toFloat()
      drawCircle(
        brush = Brush.radialGradient(
          colors = listOf(auraColor.copy(alpha = auraAlpha), Color.Transparent),
          center = center,
          radius = baseRadius
        ),
        radius = baseRadius,
        center = center
      )

      if (mood == AgentMood.LISTENING || mood == AgentMood.WAITING) {
        val ringColor1 = if (mood == AgentMood.WAITING) Color(0xFFF59E0B) else Color(0xFF38BDF8)
        val ringColor2 = if (mood == AgentMood.WAITING) Color(0xFFFDE68A) else Color(0xFFA855F7)
        val ring1R = size.minDimension * (0.28f + pulsePhase * 0.22f)
        val ring2Phase = (pulsePhase + 0.5f) % 1f
        val ring2R = size.minDimension * (0.28f + ring2Phase * 0.22f)
        drawCircle(
          color = ringColor1.copy(alpha = (1f - pulsePhase) * 0.48f),
          radius = ring1R,
          center = center,
          style = Stroke(width = 2.5f)
        )
        drawCircle(
          color = ringColor2.copy(alpha = (1f - ring2Phase) * 0.40f),
          radius = ring2R,
          center = center,
          style = Stroke(width = 2f)
        )
      }
    }

    // Layer 2: 3D-lit Agent body + laptop crossfade with live breathing/tilt/hop
    Box(
      modifier = Modifier
        .fillMaxSize(0.88f)
        .graphicsLayer {
          translationY = floatY
          rotationY = tiltY
          rotationX = tiltX
          rotationZ = spinTiltZ.value
          scaleX = moodScale * bounceScale.value
          scaleY = moodScale * bounceScale.value
          cameraDistance = 12f * density
        },
      contentAlignment = Alignment.Center
    ) {
      Image(
        painter = painterResource(id = R.drawable.alstead_agent_body),
        contentDescription = "Agent companion",
        contentScale = ContentScale.Fit,
        modifier = Modifier
          .fillMaxSize()
          .graphicsLayer { alpha = 1f - laptopAlpha }
      )
      if (laptopAlpha > 0.01f) {
        Image(
          painter = painterResource(id = R.drawable.alstead_agent_laptop),
          contentDescription = "Agent working on laptop",
          contentScale = ContentScale.Fit,
          modifier = Modifier
            .fillMaxSize()
            .graphicsLayer { alpha = laptopAlpha }
        )
      }

      // Layer 3: 60fps living eyes, animated laptop code lines, flickering screen glow,
      // thinking dots, sleepy Z's, orbital working ring, typing sparks, and Done burst!
      Canvas(modifier = Modifier.fillMaxSize()) {
        val hoodCenter = Offset(size.width * 0.515f, size.height * 0.535f)
        val glanceOffset = Offset(
          x = lookX * size.width * 0.042f,
          y = lookY * size.height * 0.030f
        )

        // Flickering cyan laptop glow + live scrolling code/search bars on the mini screen
        if (laptopAlpha > 0.05f) {
          val flicker = 0.16f + 0.09f * sin(flickerPhase.toDouble()).toFloat()
          drawCircle(
            brush = Brush.radialGradient(
              colors = listOf(
                Color(0xFF38BDF8).copy(alpha = flicker * laptopAlpha),
                Color.Transparent
              ),
              center = Offset(size.width * 0.53f, size.height * 0.64f),
              radius = size.width * 0.24f
            ),
            radius = size.width * 0.24f,
            center = Offset(size.width * 0.53f, size.height * 0.64f)
          )
          drawLaptopCodeLines(size, flickerPhase, laptopAlpha)
        }

        // Expressive eyes or Done checkmark inside the dark charcoal hood
        when (mood) {
          AgentMood.DONE -> drawGlowingCheckmark(hoodCenter, size.minDimension)
          AgentMood.THINKING -> drawFocusedEyes(
            center = hoodCenter + glanceOffset,
            dim = size.minDimension,
            openness = eyeOpenness,
            color = Color(0xFFE0E7FF)
          )
          AgentMood.WORKING -> drawFocusedEyes(
            center = hoodCenter + glanceOffset,
            dim = size.minDimension,
            openness = eyeOpenness,
            color = Color(0xFFBAE6FD)
          )
          AgentMood.LISTENING -> drawAlertEyes(
            center = hoodCenter + glanceOffset,
            dim = size.minDimension,
            openness = eyeOpenness
          )
          AgentMood.FAILED -> drawConcernedEyes(
            center = hoodCenter + glanceOffset,
            dim = size.minDimension,
            openness = eyeOpenness
          )
          else -> drawHappyEyes(
            center = hoodCenter + glanceOffset,
            dim = size.minDimension,
            openness = eyeOpenness,
            winkRight = activeReaction == 0,
            joyBoost = activeReaction == 1,
            tint = if (mood == AgentMood.WAITING) Color(0xFFFDE68A) else Color.White
          )
        }

        // Sleepy floating "z" particles in quiet idle
        if (sleepy && mood == AgentMood.IDLE) {
          drawSleepyDrift(size, breathPhase)
        }

        // Thinking floating dots above apex
        if (mood == AgentMood.THINKING) {
          val dotY = size.height * 0.17f
          val spacing = size.width * 0.055f
          for (i in -1..1) {
            val phaseOffset = (orbitPhase + i * 0.85f)
            val lift = sin(phaseOffset.toDouble()).toFloat() * size.height * 0.015f
            val alpha = 0.5f + 0.5f * ((sin(phaseOffset.toDouble()).toFloat() + 1f) / 2f)
            val pos = Offset(size.width * 0.51f + i * spacing, dotY - lift)
            drawCircle(
              color = Color(0xFFA78BFA).copy(alpha = alpha * 0.45f),
              radius = size.minDimension * 0.026f,
              center = pos
            )
            drawCircle(
              color = Color(0xFFE9D5FF).copy(alpha = alpha),
              radius = size.minDimension * 0.014f,
              center = pos
            )
          }
        }

        // Working orbital ring + rising cyan/violet typing sparks near the laptop
        if (mood == AgentMood.WORKING) {
          drawWorkingOrbitalRing(size, orbitPhase)
          drawTypingSparks(size, orbitPhase)
        }

        // Celebratory spark rays on Done or playful tap reaction
        val burstIntensity = when {
          mood == AgentMood.DONE -> 0.85f + 0.15f * sin(orbitPhase.toDouble()).toFloat()
          sparkBurst.value > 0.05f -> sparkBurst.value
          else -> 0f
        }
        if (burstIntensity > 0.05f) {
          drawCelebrationSparks(size, burstIntensity)
        }
      }
    }
  }
}

@Composable
private fun DropInVideoStage(
  rawResId: Int,
  isResumed: Boolean,
  onTap: () -> Unit,
  modifier: Modifier = Modifier
) {
  val context = LocalContext.current
  val uri = remember(rawResId) {
    Uri.parse("android.resource://${context.packageName}/$rawResId")
  }
  var firstFrameReady by remember(rawResId) { mutableStateOf(false) }
  val videoAlpha by animateFloatAsState(
    targetValue = if (firstFrameReady) 1f else 0f,
    animationSpec = tween(durationMillis = 220),
    label = "video_fade"
  )

  Box(
    modifier = modifier
      .fillMaxSize()
      .background(Color.Black)
      .clickable(
        interactionSource = remember { MutableInteractionSource() },
        indication = null,
        onClick = onTap
      ),
    contentAlignment = Alignment.Center
  ) {
    AndroidView(
      factory = { ctx ->
        VideoView(ctx).apply {
          tag = rawResId
          setVideoURI(uri)
          setOnPreparedListener { mp ->
            mp.isLooping = true
            mp.setVolume(0f, 0f)
            runCatching {
              mp.setVideoScalingMode(MediaPlayer.VIDEO_SCALING_MODE_SCALE_TO_FIT_WITH_CROPPING)
            }
            mp.setOnInfoListener { _, what, _ ->
              if (what == MediaPlayer.MEDIA_INFO_VIDEO_RENDERING_START) {
                firstFrameReady = true
              }
              false
            }
            if (isResumed) start()
          }
        }
      },
      update = { view ->
        if (view.tag != rawResId) {
          view.tag = rawResId
          firstFrameReady = false
          view.setVideoURI(uri)
        }
        if (isResumed) {
          if (!view.isPlaying) {
            view.start()
          }
        } else if (view.isPlaying) {
          view.pause()
        }
      },
      onRelease = { view ->
        view.stopPlayback()
      },
      modifier = Modifier
        .fillMaxSize()
        .graphicsLayer { alpha = videoAlpha }
    )
  }
}

private fun DrawScope.drawHappyEyes(
  center: Offset,
  dim: Float,
  openness: Float,
  winkRight: Boolean,
  joyBoost: Boolean,
  tint: Color
) {
  val eyeSpacing = dim * 0.088f
  val eyeW = dim * (if (joyBoost) 0.074f else 0.068f)
  val eyeH = dim * (if (joyBoost) 0.044f else 0.036f) * openness.coerceAtLeast(0.12f)
  val strokeW = dim * 0.022f

  listOf(-1f, 1f).forEach { side ->
    val ex = center.x + side * eyeSpacing
    val ey = center.y
    val isWink = winkRight && side > 0f
    val path = Path().apply {
      if (isWink) {
        moveTo(ex - eyeW * 0.5f, ey + eyeH * 0.1f)
        quadraticTo(ex, ey - eyeH * 0.25f, ex + eyeW * 0.5f, ey + eyeH * 0.1f)
      } else {
        moveTo(ex - eyeW * 0.5f, ey + eyeH * 0.45f)
        quadraticTo(ex, ey - eyeH * 0.95f, ex + eyeW * 0.5f, ey + eyeH * 0.45f)
      }
    }
    drawPath(
      path = path,
      color = Color(0xFF93C5FD).copy(alpha = 0.45f),
      style = Stroke(width = strokeW * 1.9f, cap = StrokeCap.Round)
    )
    drawPath(
      path = path,
      color = tint,
      style = Stroke(width = strokeW, cap = StrokeCap.Round)
    )
  }
}

private fun DrawScope.drawFocusedEyes(
  center: Offset,
  dim: Float,
  openness: Float,
  color: Color
) {
  val eyeSpacing = dim * 0.086f
  val pillW = dim * 0.068f
  val pillH = (dim * 0.024f * openness).coerceAtLeast(dim * 0.008f)

  listOf(-1f, 1f).forEach { side ->
    val left = center.x + side * eyeSpacing - pillW / 2f
    val top = center.y - pillH / 2f
    drawRoundRect(
      color = Color(0xFF38BDF8).copy(alpha = 0.42f),
      topLeft = Offset(left - 3f, top - 3f),
      size = Size(pillW + 6f, pillH + 6f),
      cornerRadius = CornerRadius(pillH, pillH)
    )
    drawRoundRect(
      color = color,
      topLeft = Offset(left, top),
      size = Size(pillW, pillH),
      cornerRadius = CornerRadius(pillH, pillH)
    )
  }
}

private fun DrawScope.drawAlertEyes(
  center: Offset,
  dim: Float,
  openness: Float
) {
  val eyeSpacing = dim * 0.088f
  val eyeW = dim * 0.056f
  val eyeH = (dim * 0.062f * openness).coerceAtLeast(dim * 0.010f)

  listOf(-1f, 1f).forEach { side ->
    val left = center.x + side * eyeSpacing - eyeW / 2f
    val top = center.y - eyeH / 2f
    drawRoundRect(
      color = Color(0xFF38BDF8).copy(alpha = 0.5f),
      topLeft = Offset(left - 4f, top - 4f),
      size = Size(eyeW + 8f, eyeH + 8f),
      cornerRadius = CornerRadius(eyeW, eyeW)
    )
    drawRoundRect(
      color = Color.White,
      topLeft = Offset(left, top),
      size = Size(eyeW, eyeH),
      cornerRadius = CornerRadius(eyeW, eyeW)
    )
  }
}

private fun DrawScope.drawConcernedEyes(
  center: Offset,
  dim: Float,
  openness: Float
) {
  val eyeSpacing = dim * 0.085f
  val eyeW = dim * 0.062f
  val strokeW = dim * 0.020f * openness.coerceAtLeast(0.4f)

  listOf(-1f, 1f).forEach { side ->
    val ex = center.x + side * eyeSpacing
    val startY = center.y - dim * 0.014f * side
    val endY = center.y + dim * 0.014f * side
    drawLine(
      color = Color(0xFFFCA5A5),
      start = Offset(ex - eyeW / 2f, startY),
      end = Offset(ex + eyeW / 2f, endY),
      strokeWidth = strokeW,
      cap = StrokeCap.Round
    )
  }
}

private fun DrawScope.drawGlowingCheckmark(center: Offset, dim: Float) {
  val path = Path().apply {
    moveTo(center.x - dim * 0.085f, center.y + dim * 0.005f)
    lineTo(center.x - dim * 0.020f, center.y + dim * 0.068f)
    lineTo(center.x + dim * 0.095f, center.y - dim * 0.060f)
  }
  val strokeW = dim * 0.028f
  drawPath(
    path = path,
    color = Color(0xFF38BDF8).copy(alpha = 0.55f),
    style = Stroke(width = strokeW * 1.9f, cap = StrokeCap.Round, join = StrokeJoin.Round)
  )
  drawPath(
    path = path,
    color = Color.White,
    style = Stroke(width = strokeW, cap = StrokeCap.Round, join = StrokeJoin.Round)
  )
}

/**
 * Renders animated scrolling mini code/search bars right over the glowing
 * laptop screen area so WORKING feels unmistakably like typing & searching.
 */
private fun DrawScope.drawLaptopCodeLines(canvasSize: Size, phase: Float, alphaScale: Float) {
  val baseX = canvasSize.width * 0.455f
  val baseY = canvasSize.height * 0.655f
  val maxW = canvasSize.width * 0.135f
  val strokeH = canvasSize.minDimension * 0.009f
  for (row in 0..2) {
    val wave = (sin((phase * 1.6f + row * 1.7f).toDouble()).toFloat() + 1f) * 0.5f
    val lineW = maxW * (0.35f + wave * 0.65f)
    val y = baseY + row * canvasSize.height * 0.022f
    val color = if (row == 1) Color(0xFFC4B5FD) else Color(0xFF7DD3FC)
    drawLine(
      color = color.copy(alpha = (0.55f + wave * 0.35f) * alphaScale),
      start = Offset(baseX, y),
      end = Offset(baseX + lineW, y),
      strokeWidth = strokeH,
      cap = StrokeCap.Round
    )
  }
}

private fun DrawScope.drawSleepyDrift(canvasSize: Size, phase: Float) {
  val originX = canvasSize.width * 0.72f
  val originY = canvasSize.height * 0.30f
  for (i in 0..2) {
    val p = ((phase / (2f * PI.toFloat())) + i * 0.33f) % 1f
    val x = originX + p * canvasSize.width * 0.09f + sin((p * 5f).toDouble()).toFloat() * 4f
    val y = originY - p * canvasSize.height * 0.12f
    val alpha = (1f - p) * 0.65f
    val sz = canvasSize.minDimension * (0.014f + p * 0.012f)
    val path = Path().apply {
      moveTo(x - sz, y - sz)
      lineTo(x + sz, y - sz)
      lineTo(x - sz, y + sz)
      lineTo(x + sz, y + sz)
    }
    drawPath(
      path = path,
      color = Color(0xFFC4B5FD).copy(alpha = alpha),
      style = Stroke(width = canvasSize.minDimension * 0.008f, cap = StrokeCap.Round, join = StrokeJoin.Round)
    )
  }
}

private fun DrawScope.drawWorkingOrbitalRing(canvasSize: Size, phase: Float) {
  val cx = canvasSize.width * 0.50f
  val cy = canvasSize.height * 0.56f
  val rx = canvasSize.width * 0.40f
  val ry = canvasSize.height * 0.115f

  rotate(degrees = -14f, pivot = Offset(cx, cy)) {
    drawOval(
      brush = Brush.sweepGradient(
        colors = listOf(
          Color(0x00A855F7),
          Color(0xCCA855F7),
          Color(0xFF38BDF8),
          Color(0xFFFFFFFF),
          Color(0x0038BDF8)
        ),
        center = Offset(cx, cy)
      ),
      topLeft = Offset(cx - rx, cy - ry),
      size = Size(rx * 2f, ry * 2f),
      style = Stroke(width = canvasSize.minDimension * 0.012f)
    )
    val cometX = cx + cos(phase.toDouble()).toFloat() * rx
    val cometY = cy + sin(phase.toDouble()).toFloat() * ry
    drawCircle(
      color = Color(0xFF38BDF8).copy(alpha = 0.55f),
      radius = canvasSize.minDimension * 0.032f,
      center = Offset(cometX, cometY)
    )
    drawCircle(
      color = Color.White,
      radius = canvasSize.minDimension * 0.014f,
      center = Offset(cometX, cometY)
    )
  }
}

private fun DrawScope.drawTypingSparks(canvasSize: Size, phase: Float) {
  for (i in 0..3) {
    val p = ((phase / (2f * PI.toFloat())) + i * 0.25f) % 1f
    val x = canvasSize.width * (0.44f + i * 0.05f + sin((p * 6f).toDouble()).toFloat() * 0.014f)
    val y = canvasSize.height * (0.69f - p * 0.13f)
    val alpha = (1f - p) * 0.85f
    val color = if (i % 2 == 0) Color(0xFF7DD3FC) else Color(0xFFC4B5FD)
    drawCircle(
      color = color.copy(alpha = alpha),
      radius = canvasSize.minDimension * (0.010f * (1f - p * 0.4f)),
      center = Offset(x, y)
    )
  }
}

private fun DrawScope.drawCelebrationSparks(canvasSize: Size, intensity: Float) {
  val origin = Offset(canvasSize.width * 0.77f, canvasSize.height * 0.25f)
  val len = canvasSize.minDimension * 0.065f * intensity
  val strokeW = canvasSize.minDimension * 0.018f
  val angles = listOf(-65f, -35f, -5f)
  for (deg in angles) {
    val rad = Math.toRadians(deg.toDouble())
    val start = Offset(
      origin.x + cos(rad).toFloat() * (canvasSize.minDimension * 0.035f),
      origin.y + sin(rad).toFloat() * (canvasSize.minDimension * 0.035f)
    )
    val end = Offset(
      start.x + cos(rad).toFloat() * len,
      start.y + sin(rad).toFloat() * len
    )
    drawLine(
      color = Color(0xFFC4B5FD).copy(alpha = intensity * 0.6f),
      start = start,
      end = end,
      strokeWidth = strokeW * 1.8f,
      cap = StrokeCap.Round
    )
    drawLine(
      color = Color.White.copy(alpha = intensity),
      start = start,
      end = end,
      strokeWidth = strokeW,
      cap = StrokeCap.Round
    )
  }
}
